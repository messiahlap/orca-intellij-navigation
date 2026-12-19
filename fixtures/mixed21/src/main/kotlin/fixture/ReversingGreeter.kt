package fixture

class ReversingGreeter : DefaultGreeter() {
    override fun greet(): String = super.greet().reversed()
}
