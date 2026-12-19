package fixture;

public final class JavaCaller {
    public String callKotlin() {
        return new DefaultGreeter().greet();
    }
}
