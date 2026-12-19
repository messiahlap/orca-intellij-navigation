package fixture;

public final class JavaBridge {
    private JavaBridge() {}

    public static String fromKotlin(DefaultGreeter greeter) {
        return greeter.kotlinMessage();
    }
}
