import { assert, test } from 'orca/testing'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseInstalledMacJdks, resolveProjectJdk, type JdkResolverOptions } from './jdk.ts'

async function fixture(run: (root: string, jdks: Record<string, string>, options: JdkResolverOptions) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(process.cwd(), '.orca', 'jdk-test-'))
  const jdks: Record<string, string> = {}
  try {
    for (const name of ['idea', 'gradle', 'maven', 'fallback', 'seventeen']) {
      const home = path.join(root, `${name}.jdk`)
      await mkdir(path.join(home, 'bin'), { recursive: true })
      await writeFile(path.join(home, 'release'), `JAVA_VERSION="${name === 'seventeen' ? '17.0.1' : '21.0.1'}"\n`)
      await writeFile(path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), '')
      jdks[name] = home
    }
    await run(root, jdks, { jdkTableFiles: [], mavenToolchainsFiles: [], installedJdks: [] })
  } finally { await rm(root, { recursive: true, force: true }) }
}

async function put(root: string, relative: string, text: string): Promise<void> {
  const file = path.join(root, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text)
}

test('parses macOS java_home inventory including vendor and display name', () => {
  const jdks = parseInstalledMacJdks('    21.0.8 (arm64) "Eclipse Adoptium" - "OpenJDK 21.0.8" /Library/Java/JavaVirtualMachines/temurin-21.0.8/Contents/Home\n')
  assert.deepEqual(jdks, [{ version: '21.0.8', name: 'OpenJDK 21.0.8', home: '/Library/Java/JavaVirtualMachines/temurin-21.0.8/Contents/Home' }])
})

test('project .idea JDK has priority over Gradle, Maven and global fallback', () => fixture(async (root, jdks, options) => {
  await put(root, '.idea/misc.xml', `<project><component name="ProjectRootManager" project-jdk-name="${jdks.idea}" project-jdk-type="JavaSDK" /></project>`)
  await put(root, 'gradle.properties', `org.gradle.java.home=${jdks.gradle}`)
  await put(root, 'pom.xml', '<project />')
  await put(root, '.mvn/toolchains.xml', `<toolchains><toolchain><type>jdk</type><configuration><jdkHome>${jdks.maven}</jdkHome></configuration></toolchain></toolchains>`)
  const result = await resolveProjectJdk(root, jdks.fallback, { ...options, mavenToolchainsFiles: [path.join(root, '.mvn/toolchains.xml')] })
  assert.equal(result.home, jdks.idea)
  assert.equal(result.source, '.idea')
}))

test('resolves .idea JDK name through IntelliJ metadata', () => fixture(async (root, jdks, options) => {
  await put(root, '.idea/misc.xml', '<project><component name="ProjectRootManager" project-jdk-name="Fixture JDK" project-jdk-type="JavaSDK" /></project>')
  const table = path.join(root, 'jdk.table.xml')
  await writeFile(table, `<application><component name="ProjectJdkTable"><jdk version="2"><name value="Fixture JDK"/><type value="JavaSDK"/><homePath value="${jdks.idea}"/></jdk></component></application>`)
  const result = await resolveProjectJdk(root, jdks.fallback, { ...options, jdkTableFiles: [table] })
  assert.equal(result.home, jdks.idea)
  assert.equal(result.source, '.idea')
}))

test('uses an explicit module JDK when project JDK is absent', () => fixture(async (root, jdks, options) => {
  await put(root, '.idea/misc.xml', '<project><component name="ProjectRootManager" languageLevel="JDK_17" /></project>')
  await put(root, '.idea/modules.xml', '<project><component name="ProjectModuleManager"><modules><module filepath="$PROJECT_DIR$/fixture.iml" /></modules></component></project>')
  await put(root, 'fixture.iml', `<module><component name="NewModuleRootManager"><orderEntry type="jdk" jdkName="${jdks.seventeen}" /></component></module>`)
  const result = await resolveProjectJdk(root, jdks.fallback, options)
  assert.equal(result.home, jdks.seventeen)
  assert.equal(result.source, '.idea')
}))

test('broken .idea falls through to Gradle java home with diagnostics', () => fixture(async (root, jdks, options) => {
  await put(root, '.idea/misc.xml', '<project><component name="ProjectRootManager" project-jdk-name="Missing JDK" project-jdk-type="JavaSDK" /></project>')
  await put(root, 'gradle.properties', `org.gradle.java.home=${jdks.gradle}`)
  const result = await resolveProjectJdk(root, jdks.fallback, options)
  assert.equal(result.home, jdks.gradle)
  assert.equal(result.source, 'gradle')
  assert.match(result.diagnostics.join('\n'), /Missing JDK/)
}))

test('Gradle toolchain version selects the matching installed JDK', () => fixture(async (root, jdks, options) => {
  await put(root, 'build.gradle.kts', 'java { toolchain { languageVersion.set(JavaLanguageVersion.of(17)) } }')
  const result = await resolveProjectJdk(root, jdks.fallback, { ...options, installedJdks: [{ name: 'OpenJDK 17', version: '17.0.1', home: jdks.seventeen }] })
  assert.equal(result.home, jdks.seventeen)
  assert.equal(result.source, 'gradle')
}))

test('broken Gradle JDK falls through to matching Maven toolchain', () => fixture(async (root, jdks, options) => {
  await put(root, 'gradle.properties', 'org.gradle.java.home=/missing/gradle-jdk')
  await put(root, 'pom.xml', '<project><build><plugins><plugin><artifactId>maven-toolchains-plugin</artifactId><configuration><toolchains><jdk><version>17</version><vendor>temurin</vendor></jdk></toolchains></configuration></plugin></plugins></build></project>')
  await put(root, '.mvn/toolchains.xml', `<toolchains><toolchain><type>jdk</type><provides><version>21</version></provides><configuration><jdkHome>${jdks.maven}</jdkHome></configuration></toolchain><toolchain><type>jdk</type><provides><version>17</version><vendor>temurin</vendor></provides><configuration><jdkHome>${jdks.seventeen}</jdkHome></configuration></toolchain></toolchains>`)
  const result = await resolveProjectJdk(root, jdks.fallback, { ...options, mavenToolchainsFiles: [path.join(root, '.mvn/toolchains.xml')] })
  assert.equal(result.home, jdks.seventeen)
  assert.equal(result.source, 'maven')
}))

test('Maven compiler release alone is not a JDK path and uses fallback', () => fixture(async (root, jdks, options) => {
  await put(root, 'pom.xml', '<project><properties><maven.compiler.release>17</maven.compiler.release></properties></project>')
  const result = await resolveProjectJdk(root, jdks.fallback, options)
  assert.equal(result.home, jdks.fallback)
  assert.equal(result.source, 'projectJavaHome')
}))

test('invalid configuration and invalid fallback produce clear no-JDK diagnostics', () => fixture(async (root, jdks, options) => {
  await put(root, '.idea/misc.xml', '<broken')
  await put(root, 'gradle.properties', 'org.gradle.java.home=relative/jdk')
  const result = await resolveProjectJdk(root, path.join(root, 'missing'), options)
  assert.equal(result.home, undefined)
  assert.equal(result.source, 'none')
  assert.match(result.diagnostics.join('\n'), /relative\/jdk/)
  assert.match(result.diagnostics.join('\n'), /projectJavaHome/)
  assert.ok(jdks.idea)
}))
