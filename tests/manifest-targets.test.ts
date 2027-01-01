import { afterEach, describe, expect, it, vi } from 'vitest'

async function loadManifest(target?: string) {
  // manifest.config.ts reads EXT_TARGET when the module loads.
  vi.resetModules()
  vi.stubEnv('EXT_TARGET', target)
  return (await import('../manifest.config')).default
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('manifest targets', () => {
  it('defaults to a Chrome module service worker without Gecko settings', async () => {
    const chrome = await loadManifest()

    expect(chrome).toHaveProperty('background', {
      service_worker: 'src/background/service-worker.ts',
      type: 'module',
    })
    expect(chrome).not.toHaveProperty('browser_specific_settings')
  })

  it.each(['chrome', '', 'unknown'])(
    'builds for Chrome with EXT_TARGET=%j',
    async target => {
      expect(await loadManifest(target)).toStrictEqual(await loadManifest())
    },
  )

  it('changes only the background and Gecko settings for Firefox', async () => {
    const chrome = await loadManifest()
    const firefox = await loadManifest('firefox')

    expect(firefox).toStrictEqual({
      ...chrome,
      background: { scripts: ['src/background/service-worker.ts'] },
      browser_specific_settings: {
        gecko: {
          id: 'rebobinate@shbernal.github.io',
          strict_min_version: '140.0',
          data_collection_permissions: { required: ['none'] },
        },
      },
    })
  })
})
