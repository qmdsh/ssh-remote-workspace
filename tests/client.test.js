import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

function loadClient() {
  const source = readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  return source.then((code) => {
    let loaded
    const fakeReact = {
      Fragment: 'Fragment',
      createElement(type, props, ...children) {
        return { type, props: props || {}, children }
      },
      useState(initial) {
        return [typeof initial === 'function' ? initial() : initial, () => {}]
      },
      useEffect() {},
      useRef(initial) {
        return { current: initial }
      },
    }
    const sandbox = {
      window: { __ModuleLoader__: { load(definition) { loaded = definition } } },
      console,
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(code, sandbox, { filename: 'client.js' })
    assert.ok(loaded, 'client bundle should call __ModuleLoader__.load')
    const mod = loaded.factory((name) => {
      if (name === 'react') return fakeReact
      throw new Error(`unexpected require: ${name}`)
    })
    return { id: loaded.id, mod }
  })
}

test('client bundle registers the settings section and renders its initial state', async () => {
  const { id, mod } = await loadClient()
  assert.equal(id, 'ssh-remote-workspace')
  assert.deepEqual(Array.from(mod.inject), ['slots'])

  const registrations = []
  const ctx = {
    logger: {},
    slots: {
      inject(name, factory) { factory() },
      register(options, Component) {
        registrations.push({ options, Component })
        return () => {}
      },
    },
  }
  mod.apply(ctx)

  const section = registrations.find(r => r.options.name === 'settings.section')
  assert.ok(section, 'registers a settings.section entry')
  assert.equal(section.options.id, 'ssh-remote-workspace')
  assert.equal(section.options.label(), 'SSH 远程工作区')
  const icon = registrations.find(r => r.options.name === 'settings.section.icon')
  assert.ok(icon)
  assert.equal(icon.options.id, 'ssh-remote-workspace')

  const tree = section.Component({ close() {} })
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'sw-root')
  // Initial state is loading: a style tag, heading and the loading placeholder render.
  const text = JSON.stringify(tree)
  assert.match(text, /SSH 远程工作区/)
  assert.match(text, /正在读取配置/)
})
