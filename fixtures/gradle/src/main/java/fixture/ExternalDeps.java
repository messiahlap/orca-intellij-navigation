package fixture;

import com.google.common.collect.ImmutableList;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ExternalDeps {
    private final ExecutorService pool = Executors.newFixedThreadPool(2);

    public List<String> names() {
        List<String> names = new ArrayList<>();
        names.add("alpha");
        names.add("beta");
        return names;
    }

    public ImmutableList<String> immutableNames() {
        return ImmutableList.of("alpha", "beta");
    }

    public String describe(Object value) {
        return String.valueOf(value).trim();
    }
}
