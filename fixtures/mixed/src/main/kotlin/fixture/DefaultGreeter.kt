package fixture

const val FIXTURE_LIMIT = 100

open class DefaultGreeter : Greeter {
    override fun greet(): String = "hello"

    fun kotlinMessage(): String = "from Kotlin"
}
