package fixture

class SemanticPreview {
    fun render(greeter: DefaultGreeter): String = greeter.greet()
}

fun renderSemanticPreview(): String = SemanticPreview().render(DefaultGreeter())
