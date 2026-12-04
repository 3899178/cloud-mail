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
}
