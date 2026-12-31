package com.fdbase.mobile.core.network

import com.fdbase.mobile.core.common.AppResult
import com.fdbase.mobile.core.model.CaptureChannelLayout
import com.fdbase.mobile.core.model.CaptureSourceType
import com.fdbase.mobile.core.model.SegmentDedupStatus
import com.fdbase.mobile.core.security.CredentialVault
import com.fdbase.mobile.core.security.ServerCredentials
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

class OkHttpCaptureSessionSyncClientTest {

    private class InMemoryVault(
        private val token: String? = "fdb_test_bearer_token",
        private val cookie: String? = null,
    ) : CredentialVault {
        override suspend fun saveCredentials(serverId: String, credentials: ServerCredentials) = Unit
        override suspend fun readCredentials(serverId: String): ServerCredentials =
            ServerCredentials(bearerToken = token, sessionCookie = cookie)
        override suspend fun saveBearerToken(serverId: String, token: String) = Unit
        override suspend fun readBearerToken(serverId: String): String? = token
        override suspend fun saveSessionCookie(serverId: String, cookie: String) = Unit
        override suspend fun readSessionCookie(serverId: String): String? = cookie
        override suspend fun clearServer(serverId: String) = Unit
        override suspend fun readSpkiPins(serverId: String): Set<String> = emptySet()
        override suspend fun saveSpkiPins(serverId: String, pins: Set<String>) = Unit
    }

    @Test
    fun `createCaptureSession, uploadCaptureSegment (unique and dup_exact), finalize, fetch, and promote use Stage 3B workspace-meetings proxy routes`() =
        runTest {
            val server = MockWebServer()
            // 1. POST /api/v1/ext/routes/workspace-meetings/capture-sessions (201)
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """
                        {
                          "id": "cs_01",
                          "org_id": "org_01",
                          "space_id": "sp_personal",
                          "space_slug": "personal-u1",
                          "user_id": "u_01",
                          "device_id": "android-pixel-9",
                          "source_type": "mobile_android",
                          "channel_layout": "mono",
                          "started_at": "2026-12-25T08:00:00Z",
                          "status": "recording",
                          "is_primary": true,
                          "quality_score": 80.0
                        }
                    """.trimIndent(),
                ),
            )
            // 2. POST /api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/segments (unique)
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """
                        {
                          "id": "seg_01",
                          "session_id": "cs_01",
                          "org_id": "org_01",
                          "seq_no": 1,
                          "start_ms": 0,
                          "end_ms": 30000,
                          "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                          "audio_fingerprint": "env32:v1:255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,128,128,128,128,128,128,128,128,128,128,128,128,128,128,128,128",
                          "vfs_file_id": "11111111-1111-4111-8111-111111111111",
                          "duration_ms": 30000,
                          "size_bytes": 960044,
                          "dedup_status": "unique",
                          "is_duplicate": false
                        }
                    """.trimIndent(),
                ),
            )
            // 3. POST /api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/segments (dup_exact)
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """
                        {
                          "id": "seg_01",
                          "session_id": "cs_01",
                          "org_id": "org_01",
                          "seq_no": 1,
                          "start_ms": 0,
                          "end_ms": 30000,
                          "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                          "vfs_file_id": "11111111-1111-4111-8111-111111111111",
                          "duration_ms": 30000,
                          "size_bytes": 960044,
                          "dedup_status": "dup_exact",
                          "duplicate_of_segment_id": "seg_01",
                          "is_duplicate": true
                        }
                    """.trimIndent(),
                ),
            )
            // 4. POST /api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/finalize (200)
            server.enqueue(
                MockResponse(
                    code = 200,
                    body = """
                        {
                          "id": "cs_01",
                          "org_id": "org_01",
                          "space_id": "sp_personal",
                          "source_type": "mobile_android",
                          "channel_layout": "mono",
                          "status": "finalized",
                          "meeting_id": "mtg_100",
                          "dedup_group_id": "dg_01",
                          "primary_session_id": "cs_01",
                          "is_primary": true,
                          "quality_score": 80.0,
                          "transcription_enqueued": true,
                          "dedup_decision": "primary_single",
                          "fingerprint_similarity": 1.0,
                          "merged_session_ids": ["cs_01"]
                        }
                    """.trimIndent(),
                ),
            )
            // 5. GET /api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01 (200)
            server.enqueue(
                MockResponse(
                    code = 200,
                    body = """
                        {
                          "id": "cs_01",
                          "status": "finalized",
                          "source_type": "mobile_android",
                          "channel_layout": "mono",
                          "meeting_id": "mtg_100",
                          "segments": [
                            {
                              "id": "seg_01",
                              "session_id": "cs_01",
                              "seq_no": 1,
                              "start_ms": 0,
                              "end_ms": 30000,
                              "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                              "vfs_file_id": "11111111-1111-4111-8111-111111111111",
                              "dedup_status": "unique",
                              "is_duplicate": false
                            }
                          ]
                        }
                    """.trimIndent(),
                ),
            )
            // 6. POST /api/v1/ext/routes/workspace-meetings/meetings/mtg_100/promote (201)
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """
                        {
                          "id": "mtg_200",
                          "org_id": "org_01",
                          "space_id": "sp_team_eng",
                          "space_slug": "team-eng",
                          "title": "Weekly Sync",
                          "status": "ready",
                          "promoted_from_meeting_id": "mtg_100",
                          "promoted_by": "u_01",
                          "promoted_at": "2026-12-25T08:30:00Z",
                          "capture_session_id": "cs_01"
                        }
                    """.trimIndent(),
                ),
            )
            server.start()

            try {
                val dispatcher = StandardTestDispatcher(testScheduler)
                val client = OkHttpCaptureSessionSyncClient(
                    httpClient = OkHttpClient(),
                    credentialVault = InMemoryVault(),
                    ioDispatcher = dispatcher,
                )
                val endpoint = ServerEndpoint(
                    serverId = "srv-1",
                    baseUrl = server.url("/").toString().trimEnd('/'),
                )

                val created = client.createCaptureSession(
                    endpoint = endpoint,
                    request = CreateCaptureSessionRequest(
                        spaceSlug = "personal-u1",
                        deviceId = "android-pixel-9",
                        title = "Weekly Sync",
                    ),
                )
                assertTrue(created is AppResult.Success)
                assertEquals("cs_01", (created as AppResult.Success).value.id)
                assertEquals(CaptureSourceType.MOBILE_ANDROID, created.value.sourceType)
                assertEquals(CaptureChannelLayout.MONO, created.value.channelLayout)

                val sha = "a".repeat(64)
                val fp = "env32:v1:" + (List(16) { 255 } + List(16) { 128 }).joinToString(",")
                val vfsId = "11111111-1111-4111-8111-111111111111"
                val segReq = UploadCaptureSegmentRequest(
                    seqNo = 1,
                    startMs = 0L,
                    endMs = 30_000L,
                    sha256 = sha,
                    audioFingerprint = fp,
                    vfsFileId = vfsId,
                    durationMs = 30_000L,
                    sizeBytes = 960_044L,
                )

                val seg1 = client.uploadCaptureSegment(endpoint, "cs_01", segReq, idempotencyKey = "idem-seg-1")
                assertTrue(seg1 is AppResult.Success)
                assertEquals(SegmentDedupStatus.UNIQUE, (seg1 as AppResult.Success).value.dedupStatus)
                assertEquals(vfsId, seg1.value.vfsFileId)
                assertFalse(seg1.value.isDuplicate)

                val segDup = client.uploadCaptureSegment(endpoint, "cs_01", segReq, idempotencyKey = "idem-seg-1")
                assertTrue(segDup is AppResult.Success)
                assertEquals(SegmentDedupStatus.DUP_EXACT, (segDup as AppResult.Success).value.dedupStatus)
                assertTrue(segDup.value.isDuplicate)
                assertEquals("seg_01", segDup.value.duplicateOfSegmentId)

                val finalized = client.finalizeCaptureSession(
                    endpoint = endpoint,
                    sessionId = "cs_01",
                    request = FinalizeCaptureSessionRequest(
                        audioFingerprint = fp,
                        totalSegments = 1,
                        totalDurationMs = 30_000L,
                    ),
                )
                assertTrue(finalized is AppResult.Success)
                assertEquals("mtg_100", (finalized as AppResult.Success).value.meetingId)
                assertTrue(finalized.value.transcriptionEnqueued)
                assertEquals("dg_01", finalized.value.dedupGroupId)

                val fetched = client.fetchCaptureSession(endpoint, "cs_01")
                assertTrue(fetched is AppResult.Success)
                assertEquals(1, (fetched as AppResult.Success).value.segments.size)

                val promoted = client.promoteMeeting(
                    endpoint = endpoint,
                    meetingId = "mtg_100",
                    request = PromoteMeetingRequest(
                        targetSpaceSlug = "team-eng",
                        stripRawAudio = true,
                        redactSpeakers = true,
                        includeVoiceprintMatches = false,
                        note = "Share summary with engineering",
                    ),
                    idempotencyKey = "idem-promote-1",
                )
                assertTrue(promoted is AppResult.Success)
                assertEquals("mtg_200", (promoted as AppResult.Success).value.id)
                assertEquals("mtg_100", promoted.value.promotedFromMeetingId)
                assertEquals("team-eng", promoted.value.spaceSlug)

                // Verify exact Stage 3B wire paths, auth headers, and serialized JSON fields
                val r1 = server.takeRequest()
                assertEquals("POST", r1.method)
                assertEquals("/api/v1/ext/routes/workspace-meetings/capture-sessions", r1.target)
                assertEquals("Bearer fdb_test_bearer_token", r1.headers["Authorization"])
                val body1 = r1.body?.utf8().orEmpty()
                assertTrue(body1.contains(""""source_type":"mobile_android""""))
                assertTrue(body1.contains(""""channel_layout":"mono""""))
                assertTrue(body1.contains(""""device_id":"android-pixel-9""""))
                assertTrue(body1.contains(""""space_slug":"personal-u1""""))

                val r2 = server.takeRequest()
                assertEquals("/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/segments", r2.target)
                assertEquals("idem-seg-1", r2.headers["Idempotency-Key"])
                val body2 = r2.body?.utf8().orEmpty()
                assertTrue(body2.contains(""""seq_no":1"""))
                assertTrue(body2.contains(""""start_ms":0"""))
                assertTrue(body2.contains(""""end_ms":30000"""))
                assertTrue(body2.contains(""""sha256":"$sha""""))
                assertTrue(body2.contains(""""vfs_file_id":"$vfsId""""))
                assertTrue(body2.contains(""""audio_fingerprint":"$fp""""))

                server.takeRequest() // r3 dup segment
                val r4 = server.takeRequest()
                assertEquals("/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01/finalize", r4.target)

                val r5 = server.takeRequest()
                assertEquals("GET", r5.method)
                assertEquals("/api/v1/ext/routes/workspace-meetings/capture-sessions/cs_01", r5.target)

                val r6 = server.takeRequest()
                assertEquals("POST", r6.method)
                assertEquals("/api/v1/ext/routes/workspace-meetings/meetings/mtg_100/promote", r6.target)
                assertEquals("idem-promote-1", r6.headers["Idempotency-Key"])
                val body6 = r6.body?.utf8().orEmpty()
                assertTrue(body6.contains(""""target_space_slug":"team-eng""""))
                assertTrue(body6.contains(""""strip_raw_audio":true"""))
                assertTrue(body6.contains(""""redact_speakers":true"""))
                assertTrue(body6.contains(""""include_voiceprint_matches":false"""))
            } finally {
                server.close()
            }
        }

    @Test
    fun `cookie authentication prepends fdbase_session prefix when raw token is stored and preserves formatted cookie`() =
        runTest {
            val server = MockWebServer()
            server.enqueue(MockResponse(code = 200, body = """{"id":"cs_cookie_1","status":"recording"}"""))
            server.enqueue(MockResponse(code = 200, body = """{"id":"cs_cookie_2","status":"recording"}"""))
            server.start()

            try {
                val dispatcher = StandardTestDispatcher(testScheduler)
                val endpoint = ServerEndpoint("srv-cookie", server.url("/").toString().trimEnd('/'))

                // Raw cookie value without "fdbase_session=" prefix
                val rawClient = OkHttpCaptureSessionSyncClient(
                    httpClient = OkHttpClient(),
                    credentialVault = InMemoryVault(token = null, cookie = "sess_raw_abc123"),
                    ioDispatcher = dispatcher,
                )
                val res1 = rawClient.fetchCaptureSession(endpoint, "cs_cookie_1")
                assertTrue(res1 is AppResult.Success)
                val req1 = server.takeRequest()
                assertNull(req1.headers["Authorization"])
                assertEquals("fdbase_session=sess_raw_abc123", req1.headers["Cookie"])

                // Already formatted cookie value containing "="
                val formattedClient = OkHttpCaptureSessionSyncClient(
                    httpClient = OkHttpClient(),
                    credentialVault = InMemoryVault(token = null, cookie = "fdbase_session=sess_pre_456"),
                    ioDispatcher = dispatcher,
                )
                val res2 = formattedClient.fetchCaptureSession(endpoint, "cs_cookie_2")
                assertTrue(res2 is AppResult.Success)
                val req2 = server.takeRequest()
                assertNull(req2.headers["Authorization"])
                assertEquals("fdbase_session=sess_pre_456", req2.headers["Cookie"])
            } finally {
                server.close()
            }
        }

    @Test
    fun `uploadAudioSegmentFile streams multi-part WAV bytes through VFS init, parts, and complete to obtain vfs_file_id`(@TempDir tempDir: File) =
        runTest {
            val wavBytes = ByteArray(10) { idx -> (idx + 1).toByte() }
            val wavFile = File(tempDir, "seg_00001.wav").apply { writeBytes(wavBytes) }

            val server = MockWebServer()
            // 1. init returns part_size_bytes = 4 -> 3 parts (4 + 4 + 2 bytes)
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """
                        {
                          "upload_id": "up_wav_1",
                          "space_slug": "personal-u1",
                          "rel_path": ".meetings/capture-sessions/cs_01/seg_00001.wav",
                          "total_size": 10,
                          "part_size": 4,
                          "part_size_bytes": 4,
                          "total_parts": 3
                        }
                    """.trimIndent(),
                ),
            )
            // 2-4. PUT part 1, 2, 3
            server.enqueue(MockResponse(code = 200, body = """{"part_index":0,"size_bytes":4}"""))
            server.enqueue(MockResponse(code = 200, body = """{"part_index":1,"size_bytes":4}"""))
            server.enqueue(MockResponse(code = 200, body = """{"part_index":2,"size_bytes":2}"""))
            // 5. complete returns authoritative space file UUID
            server.enqueue(
                MockResponse(
                    code = 200,
                    body = """
                        {
                          "file": {
                            "id": "22222222-2222-4222-8222-222222222222",
                            "space_id": "sp_personal",
                            "space_slug": "personal-u1",
                            "rel_path": ".meetings/capture-sessions/cs_01/seg_00001.wav",
                            "size_bytes": 10,
                            "mime_type": "audio/wav",
                            "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                          },
                          "rel_path": ".meetings/capture-sessions/cs_01/seg_00001.wav",
                          "name": "seg_00001.wav",
                          "size_bytes": 10,
                          "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                          "refinery_status": "skipped"
                        }
                    """.trimIndent(),
                ),
            )
            server.start()

            try {
                val dispatcher = StandardTestDispatcher(testScheduler)
                val client = OkHttpCaptureSessionSyncClient(
                    httpClient = OkHttpClient(),
                    credentialVault = InMemoryVault(token = null, cookie = "cookie_vfs_tok"),
                    ioDispatcher = dispatcher,
                )
                val endpoint = ServerEndpoint("srv-vfs", server.url("/").toString().trimEnd('/'))

                val res = client.uploadAudioSegmentFile(
                    endpoint = endpoint,
                    spaceSlug = "personal-u1",
                    relPath = ".meetings/capture-sessions/cs_01/seg_00001.wav",
                    audioFile = wavFile,
                )
                assertTrue(res is AppResult.Success)
                val blob = (res as AppResult.Success).value
                assertEquals("22222222-2222-4222-8222-222222222222", blob.vfsFileId)
                assertEquals("personal-u1", blob.spaceSlug)
                assertEquals(10L, blob.sizeBytes)

                val reqInit = server.takeRequest()
                assertEquals("POST", reqInit.method)
                assertEquals("/api/v1/spaces/personal-u1/uploads/init", reqInit.target)
                assertEquals("fdbase_session=cookie_vfs_tok", reqInit.headers["Cookie"])
                val initBody = reqInit.body?.utf8().orEmpty()
                assertTrue(initBody.contains(""""path":".meetings/capture-sessions/cs_01/seg_00001.wav""""))
                assertTrue(initBody.contains(""""size_bytes":10"""))
                assertTrue(initBody.contains(""""mime_type":"audio/wav""""))

                val reqPart1 = server.takeRequest()
                assertEquals("PUT", reqPart1.method)
                assertEquals("/api/v1/spaces/personal-u1/uploads/up_wav_1/parts/1", reqPart1.target)
                assertEquals("fdbase_session=cookie_vfs_tok", reqPart1.headers["Cookie"])
                assertArrayEquals(byteArrayOf(1, 2, 3, 4), reqPart1.body?.toByteArray())

                val reqPart2 = server.takeRequest()
                assertEquals("PUT", reqPart2.method)
                assertEquals("/api/v1/spaces/personal-u1/uploads/up_wav_1/parts/2", reqPart2.target)
                assertArrayEquals(byteArrayOf(5, 6, 7, 8), reqPart2.body?.toByteArray())

                val reqPart3 = server.takeRequest()
                assertEquals("PUT", reqPart3.method)
                assertEquals("/api/v1/spaces/personal-u1/uploads/up_wav_1/parts/3", reqPart3.target)
                assertArrayEquals(byteArrayOf(9, 10), reqPart3.body?.toByteArray())

                val reqComplete = server.takeRequest()
                assertEquals("POST", reqComplete.method)
                assertEquals("/api/v1/spaces/personal-u1/uploads/up_wav_1/complete", reqComplete.target)
                assertEquals("fdbase_session=cookie_vfs_tok", reqComplete.headers["Cookie"])
            } finally {
                server.close()
            }
        }

    @Test
    fun `uploadAudioSegmentFile fails cleanly when complete response lacks vfs file id or local file is missing`(@TempDir tempDir: File) =
        runTest {
            val server = MockWebServer()
            server.enqueue(
                MockResponse(
                    code = 201,
                    body = """{"upload_id":"up_bad","part_size_bytes":1024,"total_parts":1}""",
                ),
            )
            server.enqueue(MockResponse(code = 200, body = """{"part_index":0,"size_bytes":4}"""))
            server.enqueue(MockResponse(code = 200, body = """{"rel_path":".meetings/x.wav","size_bytes":4}"""))
            server.start()

            try {
                val dispatcher = StandardTestDispatcher(testScheduler)
                val client = OkHttpCaptureSessionSyncClient(
                    httpClient = OkHttpClient(),
                    credentialVault = InMemoryVault(),
                    ioDispatcher = dispatcher,
                )
                val endpoint = ServerEndpoint("srv-1", server.url("/").toString().trimEnd('/'))

                // Missing local file -> fails before any network call
                val missingRes = client.uploadAudioSegmentFile(
                    endpoint = endpoint,
                    spaceSlug = "personal-u1",
                    relPath = ".meetings/x.wav",
                    audioFile = File(tempDir, "does_not_exist.wav"),
                )
                assertTrue(missingRes is AppResult.Failure)

                // Existing file but server complete omits file.id -> fails
                val existing = File(tempDir, "ok.wav").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
                val badResp = client.uploadAudioSegmentFile(
                    endpoint = endpoint,
                    spaceSlug = "personal-u1",
                    relPath = ".meetings/x.wav",
                    audioFile = existing,
                )
                assertTrue(badResp is AppResult.Failure)
            } finally {
                server.close()
            }
        }

    @Test
    fun `promoteMeeting translates RFC 9457 403 error into L0-safe HumanError`() = runTest {
        val server = MockWebServer()
        server.enqueue(
            MockResponse(
                code = 403,
                body = """{"status":403,"code":"forbidden","title":"Forbidden","detail":"no write access to target space"}""",
            ),
        )
        server.start()

        try {
            val dispatcher = StandardTestDispatcher(testScheduler)
            val client = OkHttpCaptureSessionSyncClient(
                httpClient = OkHttpClient(),
                credentialVault = InMemoryVault(),
                ioDispatcher = dispatcher,
            )
            val endpoint = ServerEndpoint("srv-1", server.url("/").toString().trimEnd('/'))
            val res = client.promoteMeeting(
                endpoint = endpoint,
                meetingId = "mtg_100",
                request = PromoteMeetingRequest(targetSpaceSlug = "restricted-space"),
            )
            assertTrue(res is AppResult.Failure)
            val err = (res as AppResult.Failure).error
            assertTrue(err.title.isNotBlank())
            assertTrue(err.diagnostic?.contains("403") == true)
        } finally {
            server.close()
        }
    }
}
