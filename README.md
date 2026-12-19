# Orca IntelliJ Navigation

Первый прототип Orca custom editor для Kotlin (`.kt`, `.kts`) и Java. Навигация использует официальный **Java & Kotlin by IntelliJ IDEA LSP** (`JetBrains.intellij-server`) через persistent socket/multi-client server и стандартный LSP. Редактирование и сохранение остаются на `orca.document.session`.

## Возможности

- Cmd/Ctrl+Click, Cmd/Ctrl+B и F12 — definition.
- Cmd/Ctrl+Alt+B и gutter `↓` — implementations классов и методов.
- Иконки наследников показываются только у объявлений, для которых IntelliJ LSP реально нашёл implementations: после attach и каждой синхронизации worker выполняет `textDocument/implementation` по локальным объявлениям классов/методов (Kotlin `class`/`interface`/`object`/`fun` и Java class/interface/методы), и gutter обновляется по результатам.
- Shift+F12 — references.
- Несколько результатов открываются в picker с фильтром и read-only preview: блок соответствующего метода/класса (с аннотациями, по балансу фигурных скобок, максимум 300 строк) плюс по 10 строк контекста выше и ниже, с подсветкой синтаксиса CodeMirror, номерами строк файла и выделением target range; Enter открывает выбранный результат, Esc закрывает picker.
- Gutter `↑` у классов/интерфейсов с супертипами — восходящий picker: имена предков из списка `: Super` (Kotlin) или `extends`/`implements` (Java) разрешаются через `textDocument/definition`. Для `override fun` (Kotlin) и `@Override` (Java) `↑` у метода ищет одноимённые объявления в разрешённых файлах предков (текстовый поиск объявления по имени, без учёта сигнатур типов). Прямой LSP-запрос override→base сервер не поддерживает: `definition` возвращает сам override, `declaration` не поддерживается, `typeDefinition` ведёт к типу результата.
- Cmd+[ / Cmd+] на macOS, Ctrl+Alt+Left / Ctrl+Alt+Right на Windows/Linux — back/forward.
- IDEA Dark-подобная цветовая схема редактора.
- Синхронизация несохранённых изменений с LSP и сохранение через стандартную Orca document session.

Vue, TypeScript, запуск/отладка и другие функции OrcaJ в этот прототип не входят.

## Установка IntelliJ LSP

Сервер — отдельный проприетарный продукт JetBrains и не входит в этот репозиторий. Для каждого project root плагин запускает `bin/intellij-server --socket=127.0.0.1:0 --multi-client` с постоянными `--system-path` и `--port-file`. Runtime и индексы хранятся в `~/Library/Caches/OrcaIntelliJNavigation` на macOS или `~/.cache/orca-intellij-navigation` на других платформах. После остановки Orca worker подключается к тому же процессу и индексам; параллельный cold start защищён lock-файлом, а server завершается после 8 часов простоя. Дистрибутив содержит JetBrains Runtime, поэтому отдельный JDK для процесса сервера не нужен. JDK проекта задаётся отдельно.

Пример ручной установки pinned build 1.0.162 на macOS ARM64:

```sh
mkdir -p .orca/intellij-lsp
curl -fL \
  https://download.jetbrains.com/language-server/intellij-server/271.3588.0/intellij-server-1.0.162-mac-aarch64.vsix \
  -o .orca/intellij-lsp/server.vsix
unzip -q .orca/intellij-lsp/server.vsix -d .orca/intellij-lsp/unpacked
mv .orca/intellij-lsp/unpacked/extension/server .orca/intellij-lsp/server
```

Для других платформ в имени файла используются `mac-amd64`, `linux-aarch64`, `linux-amd64`, `win-aarch64` или `win-amd64`. Этот URL и build взяты из конфигурации `intellij-server.nvim`; перед production-релизом нужен механизм обновления и проверки официальной SHA-256 из `server-bundle.json`.

1. Прочитайте `.orca/intellij-lsp/server/EULA.txt`. Плагин не принимает лицензионное соглашение от имени пользователя.
2. В Orca Settings → Plugins → Orca IntelliJ Navigation задайте:
   - **IntelliJ LSP executable** — абсолютный путь к `server/bin/intellij-server`;
   - **Accept the JetBrains EULA** — включите только после прочтения и принятия EULA;
   - **Project JDK directory** — необязательный глобальный fallback JDK; проектные настройки имеют более высокий приоритет.
3. Для работы нужна активная **IntelliJ IDEA Ultimate**, All Products Pack или trial. Если лицензия уже активирована через IDEA/Toolbox, сервер обычно находит её сам. Интерактивная проверка и вход выполняются пользователем:

```sh
.orca/intellij-lsp/server/bin/intellij-server license status
# Если требуется вход в JetBrains Account:
.orca/intellij-lsp/server/bin/intellij-server license login
```

Плагин не запрашивает и не хранит лицензионные ключи, токены или пароли. Data sharing при запуске выставляется в `NONE`.

## Выбор JDK проекта

JDK определяется отдельно при запуске каждого workspace/project root в следующем порядке:

1. **`.idea`**: `project-jdk-name` с типом `JavaSDK` в `.idea/misc.xml`; если project JDK не задан, используется явный `<orderEntry type="jdk" jdkName="…">` первого модуля из `.idea/modules.xml`. Имя разрешается через `options/jdk.table.xml` установленных IntelliJ IDEA/IntelliJ Server и через `/usr/libexec/java_home -V` на macOS. Абсолютный путь вместо имени тоже поддерживается.
2. **Gradle**: абсолютный `org.gradle.java.home` в корневом `gradle.properties`, затем `JavaLanguageVersion.of(N)` или простое присваивание `languageVersion` в корневом `build.gradle`/`build.gradle.kts`. Для toolchain version выбирается установленный JDK с тем же feature version.
3. **Maven**: `<jdkHome>` из `.mvn/toolchains.xml` или `~/.m2/toolchains.xml`. При нескольких JDK toolchain выбирается запись, соответствующая `<version>`/`<vendor>` в конфигурации `maven-toolchains-plugin` из `pom.xml`.
4. **`projectJavaHome`**: глобальная настройка используется только если проектная конфигурация отсутствует, не поддерживается или указывает на недоступный JDK.

`maven.compiler.source`, `target` и `release` задают уровень языка и не преобразуются в путь к JDK. Resolver только читает конфигурацию и метаданные: он не выполняет build scripts и не скачивает JDK. Последующий обычный импорт проекта самим IntelliJ LSP может запускать build tooling.

Выбранный путь передается серверу как `defaultSdk`; сервер по-прежнему сам читает `.idea` и выполняет импорт проекта. В Orca log выводятся источник, исходное имя/версия, выбранный путь и причины перехода к следующему источнику или fallback. Если ничего не разрешилось, `defaultSdk` не передается и остаются стандартные defaults IntelliJ LSP. После изменения JDK-конфигурации используйте reconnect редактора.

Автоматический поиск по имени и toolchain version сейчас реализован для macOS. Абсолютные пути и IntelliJ metadata доступны независимо от `java_home`; сложные Gradle-выражения, Maven properties/ranges и автоматически скачиваемые toolchains resolver не вычисляет.

## Запуск в Orca

```sh
npm install --ignore-scripts
npm run build
orca plugin validate . --json
orca plugin dev load . --json
```

`dev load` возвращает список прав и fingerprint approval. Проверьте их и выполните напечатанную команду с `--approve` только при согласии предоставить `trusted-worker`, `workspace:read`, `workspace:write` и `settings:own`. Затем откройте Kotlin/Java-файл и выберите редактор **Orca IntelliJ Navigation**. Первая индексация Maven/Gradle может занять минуты и запускает build tooling проекта.

Для разработки без переключения окна:

```sh
orca plugin dev watch . --check --json
orca plugin shot local.intellij-navigation --editor fixtures/mixed/src/main/kotlin/fixture/Caller.kt --theme dark --out .orca/shots/editor.png
```

## Проверки

```sh
npm run build
npm run typecheck
npm test
orca plugin validate . --json
orca plugin check . --json
```

Автономные fixtures находятся в `fixtures/mixed` (OpenJDK 25) и `fixtures/mixed21` (Temurin 21) и не зависят от других проектов. Реальная LSP-проверка после установки сервера и принятия EULA:

```sh
INTELLIJ_SERVER_PATH="$PWD/.orca/intellij-lsp/server/bin/intellij-server" \
INTELLIJ_ACCEPT_EULA=1 \
INTELLIJ_PROJECT_JAVA_HOME="/path/to/jdk-17" \
npm run test:integration
```

Сценарий реальными LSP-запросами проверяет оба проекта: Kotlin→Java definition, Java→Kotlin definition, Java interface→Kotlin implementation и references из Kotlin в Java/Kotlin. Он также требует лог выбора `.idea` JDK и подтверждает выбранный путь в `intellij-server.log`. Переменная `INTELLIJ_PROJECT_JAVA_HOME` необязательна и задаёт только fallback.

## Проверено в этой итерации

- Manifest проходит `orca plugin validate` и `orca plugin check`.
- Unit/document-session тесты проходят в `orca plugin test`.
- TypeScript проходит `npm run build` / `npm run typecheck`.
- IntelliJ Server 1.0.162 (build 271.3588.0) без обязательного `projectJavaHome` реальными LSP-запросами подтвердил все четыре сценария на двух JPS fixtures: с автоматически разрешёнными OpenJDK 25.0.2 и Temurin 21.0.8. Выбранные пути подтверждены записями `intellij-server.log`.
- Development load с одобрением владельца выполнен; serverPath, EULA acceptance и OpenJDK 25 настроены через Orca settings API.
- `orca plugin shot` подтвердил открытие `.kt` и `.java`, содержимое редактора и статус `IntelliJ LSP connected` без frame errors. Screenshots: `.orca/shots/kotlin-editor-connected.png` и `.orca/shots/java-editor.png`.
- Реальные `plugin dev request` через worker подтвердили implementation Java interface→Kotlin, 4 смешанных references и read-only preview с правильными source range.
- Интерактивные definition, picker и back/forward в frame не проверены: `shot --act` отклонён, поскольку окно Orca было видимо, а скрывать/переключать окно пользователя не разрешалось. Definition подтверждён отдельной real-LSP integration, history — unit-тестом.
- Semantic class tokens проверены реальными LSP-запросами на обоих fixtures и worker подтвердил их получение живым frame. Screenshot создаётся до асинхронного semantic-ответа, поэтому итоговый semantic цвет на изображении не считается проверенным.

## Ограничения прототипа

- Только локальные workspaces и `file://` targets. `jar://`, `jrt://` и virtual dependency sources пока не открываются.
- Текущий файл сопоставляется с workspace по полному содержимому; при совпадениях нужно выбрать путь.
- **Restart LSP** переподключается без потери индексов. **Rebuild indexes** останавливает server, сохраняет прежний cache как `.backup-<timestamp>` и запускает полный project import/indexing; операция запрашивает подтверждение.
- CodeMirror подсвечивает Kotlin/Java синтаксис. При Cmd/Ctrl+hover выполняется LSP definition probe и разрешимый символ подчёркивается; probe кэшируется до изменения документа. IntelliJ semantic tokens дополнительно различают классы/интерфейсы, методы, свойства и константы (`const`/`constant` или `readonly`+`static`, фиолетовый курсив); базовая подсветка остаётся активной во время загрузки или индексации.
- Один persistent LSP server на project root; не запускайте второй экземпляр с тем же `--system-path`. Индексы desktop IDEA напрямую не используются.
- Kotlin LSP fallback не подключён: официальный IntelliJ standalone socket-режим и тёплый reconnect подтверждены на смешанных fixtures.
- Maven/Gradle импорт в этой итерации не проверен. Для fixture используется `.idea`/JPS без внешних зависимостей; на машине без `mvn` Maven-импорт останавливается при установке серверного import plugin.

## Лицензии

Код проекта — MIT. Небольшие части history/candidates адаптированы из [OrcaJ](https://github.com/juansarnaude/orcaj) (MIT); notices сохранены в `THIRD_PARTY_NOTICES.md`. IntelliJ LSP остаётся проприетарным ПО JetBrains под собственной EULA.
