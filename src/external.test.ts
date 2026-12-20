import { assert, test } from 'orca/testing'
import { pathToFileURL } from 'node:url'
import { externalLibrary } from './external.ts'

const root = '/workspace/project'

test('workspace files are not external', () => {
  assert.equal(externalLibrary(root, pathToFileURL('/workspace/project/src/Main.kt').href), undefined)
})

test('gradle cache paths resolve to group:artifact:version', () => {
  const file = pathToFileURL('/home/user/.gradle/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib/2.0.21/abc/kotlin-stdlib-2.0.21.jar').href
  assert.equal(externalLibrary(root, file), 'org.jetbrains.kotlin:kotlin-stdlib:2.0.21')
})

test('maven repository paths resolve to group:artifact:version', () => {
  const file = pathToFileURL('/home/user/.m2/repository/org/jetbrains/kotlin/kotlin-stdlib/2.0.21/kotlin-stdlib-2.0.21.jar').href
  assert.equal(externalLibrary(root, file), 'org.jetbrains.kotlin:kotlin-stdlib:2.0.21')
})

test('plain jar files outside the workspace fall back to the jar name', () => {
  const file = pathToFileURL('/opt/libs/guava-33.0.0-jre.jar').href
  assert.equal(externalLibrary(root, file), 'guava-33.0.0-jre')
})

test('non-file files outside the workspace fall back to the path', () => {
  const file = pathToFileURL('/tmp/decompiled/String.java').href
  assert.equal(externalLibrary(root, file), '/tmp/decompiled/String.java')
})

test('jar uris resolve to the jar name', () => {
  assert.equal(externalLibrary(root, 'jar:file:///home/user/.gradle/caches/modules-2/files-2.1/com.google.guava/guava/33.0.0-jre/hash/guava-33.0.0-jre.jar!/com/google/common/collect/Lists.class'), 'com.google.guava:guava:33.0.0-jre')
  assert.equal(externalLibrary(root, 'jar:file:///opt/libs/guava-33.0.0-jre.jar!/com/google/common/collect/Lists.class'), 'guava-33.0.0-jre')
})

test('jrt uris resolve to the JDK module name', () => {
  assert.equal(externalLibrary(root, 'jrt:///opt/jbr!/java.base/java/lang/StringBuilder.class'), 'java.base')
})

test('jdt uris resolve to the encoded jar name', () => {
  assert.equal(externalLibrary(root, 'jdt://contents/kotlin-stdlib-2.0.21.jar/kotlin/Unit.class'), 'kotlin-stdlib-2.0.21')
  assert.equal(externalLibrary(root, 'jdt://contents/java.base/java.lang/String.class'), 'java.base')
})
