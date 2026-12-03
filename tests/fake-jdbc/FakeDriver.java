package fake;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.Driver;
import java.sql.DriverPropertyInfo;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Properties;
import java.util.logging.Logger;

/**
 * A stand-in JDBC driver for the Database extension's tests: `jdbc:fake:shop` holds an ORDERS
 * table and an AUDIT table of the changes committed; `select sleep` waits until it is cancelled.
 */
public class FakeDriver implements Driver {
    static final List<Object[]> ORDERS = new ArrayList<>(List.of(
        new Object[] {1, "Ayşe Yılmaz", new BigDecimal("1250.50"), "PAID"},
        new Object[] {2, "Mehmet Kaya", new BigDecimal("89.90"), "NEW"},
        new Object[] {3, "O'Brien", null, "NEW"}));
    static final List<Object[]> AUDIT = new ArrayList<>();

    @Override
    public Connection connect(String url, Properties info) throws SQLException {
        if (!acceptsURL(url)) return null;
        if (!"secret".equals(info.getProperty("password")))
            throw new SQLException("password authentication failed for user \"" + info.getProperty("user") + "\"", "28P01");
        boolean[] autoCommit = {true};
        boolean[] dropped = {false};
        List<Object[]> pending = new ArrayList<>();
        Connection[] self = new Connection[1];
        self[0] = (Connection) proxy(Connection.class, (p, method, args) -> switch (method.getName()) {
            case "createStatement" -> {
                if (dropped[0]) throw new SQLException("I/O error: Connection reset", "08006");
                yield statement(self[0], autoCommit, pending, dropped);
            }
            case "isValid" -> !dropped[0];
            case "getMetaData" -> metaData(info.getProperty("user"));
            case "setAutoCommit" -> {
                autoCommit[0] = (Boolean) args[0];
                yield null;
            }
            case "getAutoCommit" -> autoCommit[0];
            case "commit" -> {
                AUDIT.addAll(pending);
                pending.clear();
                yield null;
            }
            case "rollback" -> {
                pending.clear();
                yield null;
            }
            case "getCatalog" -> "SHOP";
            case "getSchema" -> "PUBLIC";
            default -> defaultValue(method.getReturnType());
        });
        return self[0];
    }

    static Statement statement(Connection connection, boolean[] autoCommit, List<Object[]> pending, boolean[] dropped) {
        Object[] state = {null, -1, false, 0};
        return (Statement) proxy(Statement.class, (p, method, args) -> switch (method.getName()) {
            case "execute" -> {
                String sql = ((String) args[0]).trim().toLowerCase(Locale.ROOT);
                int max = (Integer) state[3];
                // As a server or a firewall does to an idle connection: the next statement fails on it.
                if (sql.equals("kill sessions")) {
                    dropped[0] = true;
                    state[1] = -1;
                    yield false;
                }
                if (sql.contains("nope")) throw new SQLException("Table \"NOPE\" not found", "42S02");
                if (sql.startsWith("select sleep")) {
                    long until = System.currentTimeMillis() + 20_000;
                    while (!(Boolean) state[2] && System.currentTimeMillis() < until) Thread.sleep(50);
                    throw new SQLException("Query cancelled", "57014");
                }
                if (sql.startsWith("select") && sql.contains("audit")) {
                    List<Object[]> rows = new ArrayList<>(AUDIT);
                    state[0] = resultSet(new String[] {"STATEMENT"}, new String[] {"VARCHAR"}, rows, max);
                    yield true;
                }
                if (sql.startsWith("select")) {
                    state[0] = resultSet(new String[] {"ID", "CUSTOMER", "AMOUNT", "STATUS"},
                        new String[] {"INTEGER", "VARCHAR", "DECIMAL", "VARCHAR"}, ORDERS, max);
                    yield true;
                }
                Object[] change = {args[0]};
                if (autoCommit[0]) AUDIT.add(change);
                else pending.add(change);
                state[0] = null;
                state[1] = sql.startsWith("update") ? 2 : 1;
                yield false;
            }
            case "getResultSet" -> state[0];
            case "getUpdateCount" -> {
                int count = (Integer) state[1];
                state[1] = -1;
                yield count;
            }
            case "getMoreResults" -> {
                state[0] = null;
                yield false;
            }
            case "setMaxRows" -> {
                state[3] = args[0];
                yield null;
            }
            case "cancel" -> {
                state[2] = true;
                yield null;
            }
            case "getConnection" -> connection;
            default -> defaultValue(method.getReturnType());
        });
    }

    static ResultSet resultSet(String[] names, String[] types, List<Object[]> rows, int max) {
        List<Object[]> kept = max > 0 && rows.size() > max ? rows.subList(0, max) : rows;
        int[] at = {-1};
        Object[] last = {null};
        ResultSetMetaData meta = (ResultSetMetaData) proxy(ResultSetMetaData.class, (p, method, args) -> switch (method.getName()) {
            case "getColumnCount" -> names.length;
            case "getColumnLabel", "getColumnName" -> names[(Integer) args[0] - 1];
            case "getColumnTypeName" -> types[(Integer) args[0] - 1];
            case "getTableName" -> names.length == 4 ? "ORDERS" : "AUDIT";
            default -> defaultValue(method.getReturnType());
        });
        return (ResultSet) proxy(ResultSet.class, (p, method, args) -> switch (method.getName()) {
            case "next" -> ++at[0] < kept.size();
            case "getMetaData" -> meta;
            case "getObject" -> last[0] = value(names, kept.get(at[0]), args[0]);
            case "getString" -> {
                Object value = value(names, kept.get(at[0]), args[0]);
                last[0] = value;
                yield value == null ? null : String.valueOf(value);
            }
            case "getInt" -> {
                Object value = value(names, kept.get(at[0]), args[0]);
                yield value == null ? 0 : ((Number) value).intValue();
            }
            case "wasNull" -> last[0] == null;
            default -> defaultValue(method.getReturnType());
        });
    }

    static Object value(String[] names, Object[] row, Object key) {
        if (key instanceof Integer index) return row[index - 1];
        int index = Arrays.asList(names).indexOf(String.valueOf(key));
        return index < 0 || index >= row.length ? null : row[index];
    }

    static DatabaseMetaData metaData(String user) {
        return (DatabaseMetaData) proxy(DatabaseMetaData.class, (p, method, args) -> switch (method.getName()) {
            case "getDatabaseProductName" -> "FakeDB";
            case "getDatabaseProductVersion" -> "4.2 (test)";
            case "getDriverName" -> "Fake JDBC";
            case "getDriverVersion" -> "1.0";
            case "getUserName" -> user;
            case "getIdentifierQuoteString" -> "\"";
            case "getSchemas" -> resultSet(new String[] {"TABLE_SCHEM", "TABLE_CATALOG"}, new String[] {"", ""},
                List.of(new Object[] {"PUBLIC", "SHOP"}, new Object[] {"SALES", "SHOP"}, new Object[] {"INFORMATION_SCHEMA", "SHOP"}), 0);
            case "getTables" -> "PUBLIC".equals(args[1])
                ? resultSet(new String[] {"TABLE_NAME", "TABLE_TYPE", "REMARKS"}, new String[] {"", "", ""},
                    List.of(new Object[] {"ORDERS", "TABLE", "Customer orders"}, new Object[] {"AUDIT", "TABLE", null},
                        new Object[] {"V_TOTALS", "VIEW", null}), 0)
                : resultSet(new String[] {"TABLE_NAME", "TABLE_TYPE", "REMARKS"}, new String[] {"", "", ""}, List.of(), 0);
            case "getPrimaryKeys" -> resultSet(new String[] {"COLUMN_NAME"}, new String[] {""},
                "ORDERS".equals(args[2]) ? List.<Object[]>of(new Object[] {"ID"}) : List.of(), 0);
            case "getColumns" -> resultSet(
                new String[] {"COLUMN_NAME", "TYPE_NAME", "COLUMN_SIZE", "NULLABLE", "REMARKS", "COLUMN_DEF"},
                new String[] {"", "", "", "", "", ""},
                "ORDERS".equals(args[2])
                    ? List.of(new Object[] {"ID", "INTEGER", 10, 0, null, null},
                        new Object[] {"CUSTOMER", "VARCHAR", 100, 0, "Who ordered", null},
                        new Object[] {"AMOUNT", "DECIMAL", 12, 1, null, null},
                        new Object[] {"STATUS", "VARCHAR", 10, 0, null, "'NEW'"})
                    : List.of(), 0);
            default -> defaultValue(method.getReturnType());
        });
    }

    static Object proxy(Class<?> type, InvocationHandler handler) {
        return Proxy.newProxyInstance(FakeDriver.class.getClassLoader(), new Class<?>[] {type}, (p, method, args) -> {
            if (method.getName().equals("toString") && method.getParameterCount() == 0) return "Fake" + type.getSimpleName();
            if (method.getName().equals("hashCode")) return System.identityHashCode(p);
            if (method.getName().equals("equals")) return p == args[0];
            return handler.invoke(p, method, args);
        });
    }

    static Object defaultValue(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class || type == long.class || type == short.class || type == byte.class) return 0;
        if (type == double.class || type == float.class) return 0.0;
        return null;
    }

    @Override
    public boolean acceptsURL(String url) {
        return url != null && url.startsWith("jdbc:fake:");
    }

    @Override
    public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
        return new DriverPropertyInfo[0];
    }

    @Override
    public int getMajorVersion() {
        return 1;
    }

    @Override
    public int getMinorVersion() {
        return 0;
    }

    @Override
    public boolean jdbcCompliant() {
        return false;
    }

    @Override
    public Logger getParentLogger() {
        return Logger.getGlobal();
    }
}
