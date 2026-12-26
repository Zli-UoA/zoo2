package zoo.android

import org.robolectric.internal.ShadowProvider

/**
 * Closes process-owned display stores before Robolectric reuses the sandbox.
 * Inspect the registries here so production needs no test-only reset API.
 */
class DisplayStoreTestReset : ShadowProvider {
    override fun reset() {
        val registry = AccountReadStore.process
        try {
            synchronized(registry) {
                val stores = AccountReadStore.Registry::class.java.getDeclaredField("stores")
                    .apply { isAccessible = true }.get(registry) as Map<*, *>
                stores.values.toList().forEach { registry.logout(it as AccountReadStore, erase = false) }
                check(stores.isEmpty())
            }
        } finally {
            synchronized(DisplayDatabase.Companion) {
                // Include handles opened directly by display caches and SQLite fixtures.
                val active = DisplayDatabase::class.java.getDeclaredField("active")
                    .apply { isAccessible = true }.get(null) as Map<*, *>
                active.values.toList().forEach { (it as DisplayDatabase).close(erase = false) }
                check(active.isEmpty())
            }
        }
    }

    override fun getProvidedPackageNames(): Array<String> = emptyArray()

    override fun getShadows(): Collection<Map.Entry<String, String>> = emptyList()
}
