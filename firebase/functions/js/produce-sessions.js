const functions = require('firebase-functions')
const admin = require('firebase-admin')
const { regionalFunctions } = require('./function-region')
const fetch = require('node-fetch')
const {
    deleteDeliveredRecordings,
    notifyDembraneBridge,
} = require('./dembrane-bridge')

const {
    VTT_FLUSH_WAIT_MS,
    TRX_SETTLE_MS,
    listSessionFiles,
    listUntilMp4,
    mp4sOf,
    vttsOf,
    registerMp4s,
    registerVtts,
    mergeTranscript,
    reconcileArtifacts,
} = require('./session-artifacts')
const { deliverSessionArtifacts } = require('./external-integrations')

const firestore = admin.firestore()
const storage = admin.storage()
const bucketName = functions.config().agora.storage_bucket_name
const dembraneBridgeUrl = functions.config().dembrane?.bridge_url
const dembraneBridgeToken = functions.config().dembrane?.bridge_token
const deleteRecordingsAfterDelivery =
    String(functions.config().dembrane?.delete_recordings_after_delivery) === 'true'

const artifactLookupAttempts = 6
const artifactLookupDelayMs = 10000
const bridgeSignedUrlExpiration = 24 * 60 * 60 * 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function getErrorMessage(err) {
    return err instanceof Error ? err.message : String(err)
}

async function listMp4Files({ bucket, gcsPrefix }) {
    const [files] = await bucket.getFiles({ prefix: `${gcsPrefix}/` })
    return files
        .filter((file) => file.name.endsWith('.mp4'))
        .sort((left, right) => left.name.localeCompare(right.name))
}

async function waitForMp4Files({ bucket, gcsPrefix, sessionId }) {
    for (let attempt = 1; attempt <= artifactLookupAttempts; attempt += 1) {
        const mp4Files = await listMp4Files({ bucket, gcsPrefix })
        if (mp4Files.length > 0) {
            return mp4Files
        }

        if (attempt < artifactLookupAttempts) {
            console.log(
                `No MP4 found under ${gcsPrefix}/ for session ${sessionId} on attempt ${attempt}/${artifactLookupAttempts}. Retrying in ${artifactLookupDelayMs}ms`
            )
            await sleep(artifactLookupDelayMs)
        }
    }

    throw new Error(
        `No MP4 found under ${gcsPrefix}/ for session ${sessionId} after ${artifactLookupAttempts} attempts`
    )
}

// On stop, register MP4/VTT artifacts and merge the transcript, then hand
// the recording to the Dembrane bridge when the event is linked to Echo.
// 540s leaves time for recording conversion and the Echo upload.
const produceSessions = regionalFunctions()
    .runWith({ timeoutSeconds: 540 })
    .firestore.document('recording-sessions/{sessionId}')
    .onUpdate(async (change, context) => {
        const before = change.before.data()
        const after = change.after.data()

        if (before.status === after.status) return null
        if (after.status !== 'stopped') return null

        const sessionId = context.params.sessionId
        const gcsPrefix = after.gcsPrefix
        if (!gcsPrefix) {
            console.warn(`Session ${sessionId} has no gcsPrefix, skipping post-processing`)
            return null
        }

        const bucket = storage.bucket(bucketName)
        const ref = change.after.ref
        const listFiles = () => listSessionFiles(bucket, gcsPrefix)

        let allFiles
        try {
            allFiles = await listFiles()
        } catch (err) {
            console.error(`Error listing files for session ${sessionId}:`, err)
            return null
        }

        // --- Register MP4 ---
        // MP4 upload can lag the stop. Retry only if recording ran.
        let waitedMs = 0
        let finalMp4Files = []
        try {
            const bridgeEnabled = String(functions.config().dembrane?.enabled) === 'true'
            if (bridgeEnabled && after.dembraneProjectId) {
                // Dembrane-linked sessions must have an MP4; this throws if
                // none appears so the failure is recorded on the session.
                finalMp4Files = await waitForMp4Files({ bucket, gcsPrefix, sessionId })
            } else {
                const hadRecording =
                    after.agoraResourceId != null || after.agoraSid != null
                if (hadRecording && mp4sOf(allFiles).length === 0) {
                    const result = await listUntilMp4({ listFiles, initialFiles: allFiles })
                    allFiles = result.files
                    waitedMs = result.waitedMs
                }
                finalMp4Files = mp4sOf(allFiles)
            }

            if (finalMp4Files.length === 0) {
                console.warn(
                    `No MP4 found under ${gcsPrefix}/ for session ${sessionId} after waiting ${waitedMs}ms`
                )
            } else {
                await registerMp4s(ref, finalMp4Files)
                console.log(
                    `Registered ${
                        finalMp4Files.length
                    } MP4(s) for session ${sessionId} after ${waitedMs}ms: ${finalMp4Files
                        .map((f) => f.name)
                        .join(', ')}`
                )
            }

            const delivered = await notifyDembraneBridge({
                enabled: bridgeEnabled,
                sessionRef: ref,
                sessionId,
                sessionData: after,
                mp4Files: finalMp4Files,
                bridgeUrl: dembraneBridgeUrl,
                bridgeToken: dembraneBridgeToken,
                fetchImpl: fetch,
                fieldValue: admin.firestore.FieldValue,
                signedUrlExpirationMs: bridgeSignedUrlExpiration,
            })

            if (delivered === true) {
                await deleteDeliveredRecordings({
                    enabled: deleteRecordingsAfterDelivery,
                    bucket,
                    gcsPrefix,
                    sessionRef: ref,
                    sessionId,
                    fieldValue: admin.firestore.FieldValue,
                })
            }

            await change.after.ref.update({
                'postProcessing.lastAttemptAt':
                    admin.firestore.FieldValue.serverTimestamp(),
                'postProcessing.lastCompletedAt':
                    admin.firestore.FieldValue.serverTimestamp(),
                'postProcessing.lastError': admin.firestore.FieldValue.delete(),
            })
        } catch (err) {
            const message = getErrorMessage(err)
            console.error(`Error post-processing session ${sessionId}:`, err)
            try {
                await change.after.ref.update({
                    'postProcessing.lastAttemptAt':
                        admin.firestore.FieldValue.serverTimestamp(),
                    'postProcessing.lastError': message,
                })
            } catch (updateErr) {
                console.error(
                    `Error recording post-processing failure for session ${sessionId}:`,
                    updateErr
                )
            }
            // Keep transcript registration independent of bridge delivery failures.
        }

        // --- Register VTT transcript files ---
        let finalVttFiles = []
        const hasSTT = after.agoraRttAgentId != null
        try {
            let vttFiles = vttsOf(allFiles)

            // Wait for STT flush; MP4 wait counts toward it.
            if (vttFiles.length === 0 && hasSTT) {
                const remainingMs = Math.max(0, VTT_FLUSH_WAIT_MS - waitedMs)
                if (remainingMs > 0) {
                    console.log(
                        `No VTT files yet for STT-enabled session ${sessionId}, waiting ${remainingMs}ms for agent flush...`
                    )
                    await sleep(remainingMs)
                }
                allFiles = await listFiles()
                vttFiles = vttsOf(allFiles)
            }

            finalVttFiles = vttFiles
            if (vttFiles.length === 0) {
                console.log(`No VTT files found under ${gcsPrefix}/ for session ${sessionId}`)
            } else {
                await registerVtts(ref, vttFiles)
                console.log(
                    `Registered ${vttFiles.length} VTT file(s) for session ${sessionId}: ${vttFiles
                        .map((f) => f.name)
                        .join(', ')}`
                )
            }
        } catch (err) {
            console.error(`Error registering VTT for session ${sessionId}:`, err)
        }

        // --- Merge VTT fragments into one CSV transcript ---
        // Zero VTTs: header-only CSV is left to the late pass, after the settle window.
        try {
            if (finalVttFiles.length > 0) {
                const outPath = await mergeTranscript({
                    bucket,
                    firestore,
                    ref,
                    session: after,
                    vttFiles: finalVttFiles,
                    mp4Files: finalMp4Files,
                })
                console.log(`Registered merged transcript for session ${sessionId}: ${outPath}`)
            }
        } catch (err) {
            console.error(`Error merging transcript for session ${sessionId}:`, err)
        }

        // --- Late pass: pick up fragments that landed after the first merge ---
        if (hasSTT || finalMp4Files.length > 0) {
            try {
                // No VTTs yet: wait out the settle window so the empty CSV is final.
                const stoppedMs = after.stoppedAt?.toMillis?.() ?? Date.now()
                const settleLeftMs = TRX_SETTLE_MS - (Date.now() - stoppedMs)
                const lateWaitMs =
                    hasSTT && finalVttFiles.length === 0
                        ? Math.max(VTT_FLUSH_WAIT_MS, settleLeftMs + 1000)
                        : VTT_FLUSH_WAIT_MS
                await sleep(lateWaitMs)
                const fresh = (await ref.get()).data()
                const result = await reconcileArtifacts({
                    bucket,
                    firestore,
                    ref,
                    session: fresh,
                    deleteField: admin.firestore.FieldValue.delete(),
                })
                if (result.repaired) {
                    console.log(
                        `Late reconcile for session ${sessionId}: ${JSON.stringify(result)}`
                    )
                }
            } catch (err) {
                console.error(`Error in late reconcile for session ${sessionId}:`, err)
            }
        }

        // --- Send ready artifacts to external integrations ---
        // Runs last and never throws, so it cannot block artifact processing.
        await deliverSessionArtifacts({ sessionId, sessionRef: ref })

        return null
    })

module.exports = produceSessions
