import console from 'node:console'
import process from 'node:process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
function vueFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? vueFiles(path) : entry.isFile() && path.endsWith('.vue') ? [path] : []
  })
}
let failed = false
const files = vueFiles(join(root, 'src'))
for (const [index, filename] of files.entries()) {
  const label = relative(root, filename)
  try {
    const { descriptor, errors } = parse(readFileSync(filename, 'utf8'), { filename })
    if (errors.length) throw errors[0]
    const id = `template-check-${index}`
    const script =
      descriptor.script || descriptor.scriptSetup
        ? compileScript(descriptor, { id, isProd: true })
        : undefined
    if (!descriptor.template) continue
    const lang = descriptor.scriptSetup?.lang ?? descriptor.script?.lang
    const result = compileTemplate({
      filename,
      id,
      source: descriptor.template.content,
      isProd: true,
      scoped: descriptor.styles.some((style) => style.scoped),
      compilerOptions: {
        bindingMetadata: script?.bindings,
        expressionPlugins: lang && /tsx?$/.test(lang) ? ['typescript'] : [],
      },
    })
    for (const error of result.errors) {
      failed = true
      const line = error.loc ? descriptor.template.loc.start.line + error.loc.start.line - 1 : '?'
      console.error(`${label}:${line}: ${error.message ?? error}`)
    }
  } catch (error) {
    failed = true
    console.error(`${label}: ${error.message ?? error}`)
  }
}
if (failed) process.exitCode = 1
else console.log(`Vue production template syntax: ${files.length} components passed`)
