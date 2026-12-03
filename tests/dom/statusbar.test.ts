// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { StatusBar } from '@renderer/components/Header'
import { useAppStore } from '@renderer/store/app'
import { useQueueStore } from '@renderer/store/queue'
import { createTranslator } from '@renderer/i18n'

it('preserves the full default-engine identity alongside account and queue details', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const version = '2.8.1-nightly.20261128.2.1+3b02b4c55576'
  const enginePath = '/Application Support/IPATool GUI/engines/nightly/' + version + '/ipatool'
  useAppStore.setState({
    t: createTranslator('en-US'),
    engine: { state: 'ready', version, path: enginePath, source: 'managed', message: null, code: null, download: null },
    account: { name: 'Test', email: 'long-account-name@example.test' },
  })
  useQueueStore.setState({ stats: { ...useQueueStore.getState().stats, error: 3 } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(StatusBar)))
    const engine = container.querySelector('footer > span')!
    expect(engine.textContent).toBe('Default engine: ' + version)
    expect(engine.getAttribute('title')).toContain(version)
    expect(engine.getAttribute('title')).toContain(enginePath)
    expect(container.textContent).toContain('Account: long-account-name@example.test')
    expect(container.textContent).toContain('Queue: Idle · 3 ✕')
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
