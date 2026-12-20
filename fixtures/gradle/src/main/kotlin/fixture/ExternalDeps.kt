package fixture

import com.google.common.collect.ImmutableList
import java.util.concurrent.Executors

class ExternalDeps {
    private val pool = Executors.newFixedThreadPool(2)

    fun stdlib(): Int = listOf("alpha", "beta", "gamma")
        .filter { it.length > 4 }
        .sumOf { it.length }

    fun jdk(): String = StringBuilder("external")
        .append('-')
        .append(System.currentTimeMillis())
        .toString()

    fun safe(): Result<Int> = runCatching { "42".toInt() }

    fun guava(): ImmutableList<String> = ImmutableList.of("alpha", "beta")
}
