package com.al1s.terminal.protocol

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class TaskPackageSmokeTest {
    @Test fun verifiesAnIncomingTaskPackage() {
        val body = """{"steps":[{"action":"wait"}]}"""
        val digest = "3009694b7067c38473caccd77676a69214aa8b394ec68ee9836bedf3795dbd92"
        val task = TaskPackage("package-1", "attempt-1", digest, JSONObject(body), body)
        assertEquals(body, PackageCanonicalText.verified(task))
    }
}
