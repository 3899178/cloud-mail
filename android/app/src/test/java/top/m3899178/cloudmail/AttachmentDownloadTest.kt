package top.m3899178.cloudmail

import java.io.ByteArrayOutputStream
import java.io.IOException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class AttachmentDownloadTest {
    private val data = ByteArray(65_547) { it.toByte() }

    @Test fun savesCompleteBinaryAndEmptyAttachments() {
        val destination = ByteArrayOutputStream()
        copyAttachment(data.inputStream(), destination, data.size.toLong()) {}
        assertArrayEquals(data, destination.toByteArray())
        destination.reset()
        copyAttachment(byteArrayOf().inputStream(), destination, 0) {}
        assertEquals(0, destination.size())
    }

    @Test fun rejectsShortAndOverlongResponses() {
        assertThrows(IOException::class.java) {
            copyAttachment(data.inputStream(), ByteArrayOutputStream(), data.size.toLong() + 1) {}
        }
        val destination = ByteArrayOutputStream()
        assertThrows(IOException::class.java) {
            copyAttachment(data.inputStream(), destination, 32_768) {}
        }
        assertEquals(32_768, destination.size())
    }

    @Test fun checksTheSessionBeforeWritingAndSupportsOlderResponsesWithoutSize() {
        val destination = ByteArrayOutputStream()
        var checks = 0
        assertThrows(IOException::class.java) {
            copyAttachment(data.inputStream(), destination, null) {
                if (++checks == 3) throw IOException("Session changed")
            }
        }
        assertEquals(32_768, destination.size())
        destination.reset()
        copyAttachment(data.inputStream(), destination, null) {}
        assertArrayEquals(data, destination.toByteArray())
    }

    @Test fun signOutDuringCloseDiscardsTheDocument() {
        var current = true
        var deleted = 0
        val result = saveAttachment(
            check = { if (!current) throw IOException("session changed") },
            transfer = { consume -> consume(data.inputStream(), data.size.toLong()) },
            open = { object : ByteArrayOutputStream() {
                override fun close() { super.close(); current = false }
            } },
            delete = { deleted++; true },
        )
        assertEquals(1, deleted)
        assertEquals(DownloadResult.FAILED, result)
    }

    @Test fun expiredTransferCannotOpenDestinationAndReportsFailedCleanup() {
        for (throws in listOf(false, true)) {
            var current = true
            var opened = false
            val result = saveAttachment(
                check = { if (!current) throw IOException("session changed") },
                transfer = { consume -> current = false; consume(data.inputStream(), null) },
                open = { opened = true; ByteArrayOutputStream() },
                delete = { if (throws) throw IOException("provider offline"); false },
            )
            assertEquals(false, opened)
            assertEquals(DownloadResult.CLEANUP_FAILED, result)
        }
    }

    @Test fun closeDrainsCreatedDocumentsWithoutStartingQueuedTransfers() {
        val queue = AttachmentQueue()
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val finished = java.util.concurrent.CountDownLatch(2)
        val results = mutableListOf<DownloadResult>()
        var transfers = 0
        var cleaned = 0
        repeat(2) {
            queue.submit { check ->
                results += saveAttachment(
                    check = check,
                    transfer = { consume ->
                        transfers++
                        entered.countDown()
                        release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                        consume(data.inputStream(), null)
                    },
                    open = { ByteArrayOutputStream() },
                    delete = { cleaned++; true },
                )
                finished.countDown()
            }
        }
        try {
            assertEquals(true, entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
        } finally {
            queue.close()
            release.countDown()
        }
        assertEquals(true, finished.await(5, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals(listOf(DownloadResult.FAILED, DownloadResult.FAILED), results)
        assertEquals(1, transfers)
        assertEquals(2, cleaned)
    }
}
