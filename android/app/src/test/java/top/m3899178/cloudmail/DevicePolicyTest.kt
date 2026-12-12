package top.m3899178.cloudmail

import org.junit.Assert.*
import org.junit.Test

class DevicePolicyTest {
    @Test fun bridgeAcceptsOnlyTheTrustedMainFrame() {
        val origin = MailOrigin("https://mail.3899178.top")
        assertTrue(origin.acceptsMessage("https://mail.3899178.top", true))
        assertFalse(origin.acceptsMessage("https://mail.3899178.top", false))
        assertFalse(origin.acceptsMessage("https://mail.3899178.top:444", true))
        assertFalse(origin.acceptsMessage("https://mail.3899178.top.evil.test", true))
        assertFalse(origin.acceptsMessage("https://user@mail.3899178.top", true))
        assertFalse(origin.acceptsMessage("http://mail.3899178.top", true))
        assertFalse(origin.acceptsMessage("file:///android_asset/index.html", true))
        assertFalse(origin.acceptsDownload("https://elsewhere.test/attachments/123"))
        assertFalse(origin.acceptsDownload("https://mail.3899178.top/api/devices"))
        assertFalse(origin.acceptsDownload("https://mail.3899178.top/attachments/%2e%2e/api/devices"))
        assertFalse(origin.acceptsDownload("https://mail.3899178.top/attachments/../api/devices"))
        assertTrue(origin.acceptsDownload("https://mail.3899178.top/api/unified/messages/ref/attachments/1"))
    }

    @Test fun pkceMatchesTheS256TestVector() {
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", Pkce.challenge(verifier))
        assertTrue(Pkce.createVerifier().matches(Regex("[A-Za-z0-9_-]{43}")))
    }

    @Test fun oldOrReplayedNotificationResultsDoNotAdvanceState() {
        val cursor = MailCursor(11, 13)
        assertFalse(cursor.advances(cursor))
        assertFalse(MailCursor(12, 12).advances(cursor))
        assertTrue(MailCursor(11, 14).advances(cursor))
        assertTrue(MailCursor(12, 13).advances(cursor))
    }

    @Test fun cancelledNotificationCanBeRetriedUntilPosted() {
        var cursor = MailCursor(7, 4)
        val update = MailUpdate(3, MailCursor(8, 6))
        val posted = mutableListOf<Int>()
        update.applyTo(cursor, { false }) { cursor = it }
        assertEquals(MailCursor(7, 4), cursor)
        repeat(2) {
            update.applyTo(cursor, { posted.add(it) }) { cursor = it }
        }
        assertEquals(listOf(3), posted)
        assertEquals(update.cursor, cursor)
    }

    @Test fun permissionFailureLeavesNotificationPending() {
        var cursor = MailCursor(7, 4)
        val update = MailUpdate(1, MailCursor(7, 5))
        try {
            update.applyTo(cursor, { throw SecurityException() }) { cursor = it }
            fail("Expected notification to be denied")
        } catch (_: SecurityException) {
            assertEquals(MailCursor(7, 4), cursor)
        }
    }

    @Test fun alreadyReadArrivalsAdvanceSilentlyAndNeitherCursorCanRegress() {
        var cursor = MailCursor(7, 4)
        MailUpdate(0, MailCursor(8, 4)).applyTo(cursor, { error("Unexpected notification") }) { cursor = it }
        assertEquals(MailCursor(8, 4), cursor)
        MailUpdate(1, MailCursor(7, 6)).applyTo(cursor, { error("Stale update") }) { error("Cursor regressed") }
    }
}
