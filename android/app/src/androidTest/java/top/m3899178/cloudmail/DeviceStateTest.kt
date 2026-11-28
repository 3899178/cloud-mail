package top.m3899178.cloudmail

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DeviceStateTest {
    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun clearBefore() = DeviceState.invalidate(context)
    @After fun clearAfter() = DeviceState.invalidate(context)

    @Test fun storesCiphertextAndRejectsAReplayedResultOrAResultFromThePreviousOwner() {
        val old = DeviceBinding("old-device", "notification-test-token", Long.MAX_VALUE, MailCursor(0, 0))
        val generation = DeviceState.currentGeneration()
        assertTrue(DeviceState.install(context, generation, old))
        val stored = context.getSharedPreferences(DEVICE_PREFERENCES, Context.MODE_PRIVATE)
            .getString(DEVICE_RECORD, null)
        assertNotNull(stored)
        assertFalse(stored!!.contains(old.token))
        assertEquals(old, DeviceState.binding(context))

        val delivered = mutableListOf<Int>()
        val update = MailUpdate(2, MailCursor(1, 1))
        DeviceState.advanceIfCurrent(context, old, update) { delivered.add(it) }
        DeviceState.advanceIfCurrent(context, old, update) { delivered.add(it) }
        assertEquals(listOf(2), delivered)

        val beforeLogout = DeviceState.currentGeneration()
        DeviceState.invalidate(context)
        assertNull(DeviceState.binding(context))
        assertFalse(DeviceState.install(context, beforeLogout, old))
        val next = old.copy(id = "new-device", token = "new-owner-token")
        assertTrue(DeviceState.install(context, DeviceState.currentGeneration(), next))
        DeviceState.advanceIfCurrent(context, old, MailUpdate(3, MailCursor(2, 2))) { delivered.add(it) }
        DeviceState.invalidate(context, old.id)
        assertEquals(next, DeviceState.binding(context))
        assertEquals(listOf(2), delivered)
    }
}
