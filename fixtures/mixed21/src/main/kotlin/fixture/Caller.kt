package fixture

fun callJava(greeter: Greeter): String =
    JavaBridge.fromKotlin(DefaultGreeter()) + greeter.greet()
