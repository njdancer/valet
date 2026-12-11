// What the partitions present as. By default both send the UA string of Chrome at the bundled
// Chromium's real major version, with Nick's en-AU language: run 4 of the live probe
// (docs/findings/2026-11-07-woolworths-live-probe.md) showed Akamai refusing Electron's own UA from
// his IP and accepting this one, and D24 allows matching what the person's own browser sends.
// Electron's own UA is an explicit opt-in.
//
// The session's UA and Accept-Language don't reach navigator.language, which follows the Mac's
// language list instead, so each page also gets a DevTools user-agent override. That override has
// to restate the client hints, or navigator.userAgentData comes back empty; by default it restates
// exactly what the engine reports (a GREASE brand and Chromium). Naming Google Chrome too is D24a,
// still open, and only happens when the driver is asked to.

import { ValetError } from '@valet/core'
import type { HeaderList, UserAgentOverride } from './platform'

/** `chrome`: the clean Chrome UA and en-AU (the default). `electron`: Electron's own, untouched. */
export type UserAgentMode = 'chrome' | 'electron'

/** Client-hint brands: the engine's own (`Chromium`), or also `Google Chrome` (D24a). */
export type ClientHintBrands = 'engine' | 'chrome'

/**
 * The language list the partitions are given, as Electron and the DevTools protocol take it:
 * codes only. Chromium adds the weights itself, so the header goes out as en-AU,en;q=0.9, as
 * Nick's Chrome sends it, and navigator.language is en-AU.
 */
export const LANGUAGES = 'en-AU,en'

/**
 * LANGUAGES as the Accept-Language header Chromium makes of it, for a request the driver sends
 * itself and must word the same way.
 */
export const ACCEPT_LANGUAGE = 'en-AU,en;q=0.9'

const PLATFORM_TOKENS: Readonly<Record<string, string>> = {
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  win32: 'Windows NT 10.0; Win64; x64',
  linux: 'X11; Linux x86_64',
}

/** Chrome's reduced UA string: major version only, frozen platform token. */
export function cleanChromeUserAgent(chromeVersion: string, os: string): string {
  return `Mozilla/5.0 (${PLATFORM_TOKENS[os] ?? PLATFORM_TOKENS['linux']}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor(chromeVersion)}.0.0.0 Safari/537.36`
}

/** The engine a platform reports, as the override needs it. */
export interface EngineInfo {
  /** Full Chromium version, e.g. 152.0.7977.169. */
  readonly chromeVersion: string
  readonly os: string
  /** The OS's own version, e.g. 15.5.0 on macOS. */
  readonly systemVersion: string
  /** Node's process.arch: arm64, x64, … */
  readonly arch: string
}

const LINUX = { platform: 'Linux', navigator: 'Linux x86_64' }
const CLIENT_HINT_PLATFORMS: Readonly<Record<string, { platform: string; navigator: string }>> = {
  darwin: { platform: 'macOS', navigator: 'MacIntel' },
  win32: { platform: 'Windows', navigator: 'Win32' },
  linux: LINUX,
}

// Chromium's GREASE brand: a "Not A Brand" entry with varying punctuation, version and position,
// all seeded from the major version, so that servers can't hard-code the list. Mirrors
// components/embedder_support/user_agent_utils.cc. The e2e suite checks the engine-brands
// override against what Electron's Chromium reports with no override at all.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_']
const GREASE_VERSIONS = ['8', '99', '24']
const TWO_BRAND_ORDERS: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 0],
]
const THREE_BRAND_ORDERS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
]

/** The brand names in order: GREASE, Chromium and, for `chrome`, Google Chrome, placed by seed. */
function brandNames(major: number, brands: ClientHintBrands): string[] {
  const grease = `Not${GREASE_CHARS[major % GREASE_CHARS.length]}A${GREASE_CHARS[(major + 1) % GREASE_CHARS.length]}Brand`
  if (brands === 'engine') {
    const [greaseAt, chromiumAt] = TWO_BRAND_ORDERS[major % 2] as [number, number]
    const ordered = ['', '']
    ordered[greaseAt] = grease
    ordered[chromiumAt] = 'Chromium'
    return ordered
  }
  const [greaseAt, chromiumAt, chromeAt] = THREE_BRAND_ORDERS[major % THREE_BRAND_ORDERS.length] as [
    number,
    number,
    number,
  ]
  const ordered = ['', '', '']
  ordered[greaseAt] = grease
  ordered[chromiumAt] = 'Chromium'
  ordered[chromeAt] = 'Google Chrome'
  return ordered
}

/**
 * The DevTools override every page gets with the chrome user agent: the clean UA, en-AU, and client
 * hints that describe this machine and engine as they are, naming Google Chrome only for `chrome`.
 */
export function chromeUserAgentOverride(engine: EngineInfo, brands: ClientHintBrands): UserAgentOverride {
  const major = chromeMajor(engine.chromeVersion)
  const greaseVersion = GREASE_VERSIONS[major % GREASE_VERSIONS.length] as string
  const names = brandNames(major, brands)
  const isGrease = (brand: string) => brand.startsWith('Not')
  const platform = CLIENT_HINT_PLATFORMS[engine.os] ?? LINUX
  return {
    userAgent: cleanChromeUserAgent(engine.chromeVersion, engine.os),
    acceptLanguage: LANGUAGES,
    platform: platform.navigator,
    userAgentMetadata: {
      brands: names.map((brand) => ({ brand, version: isGrease(brand) ? greaseVersion : String(major) })),
      fullVersionList: names.map((brand) => ({
        brand,
        version: isGrease(brand) ? `${greaseVersion}.0.0.0` : engine.chromeVersion,
      })),
      platform: platform.platform,
      platformVersion: engine.systemVersion,
      architecture: engine.arch.startsWith('arm') ? 'arm' : 'x86',
      model: '',
      mobile: false,
      bitness: engine.arch.endsWith('64') ? '64' : '32',
      wow64: false,
      formFactors: ['Desktop'],
    },
  }
}

/**
 * What a page under `override` sends ahead of Accept on a fetch(), in Chrome's order and case, for a
 * request the driver makes itself and must present the same way: the low-entropy client hints, the
 * UA and Accept-Language. Recorded from Electron 44's page fetch(); the e2e suite diffs the two.
 */
export function pageIdentityHeaders(override: UserAgentOverride): HeaderList {
  const metadata = override.userAgentMetadata
  const brands = metadata.brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(', ')
  return [
    ['sec-ch-ua-platform', `"${metadata.platform}"`],
    ['User-Agent', override.userAgent],
    ['sec-ch-ua', brands],
    ['Accept-Language', ACCEPT_LANGUAGE],
    ['sec-ch-ua-mobile', metadata.mobile ? '?1' : '?0'],
  ]
}

/**
 * The low-entropy client hints Chrome puts first on every https navigation, in its order. Electron
 * has no client-hints delegate, so its navigations go out without them while its fetch() sends
 * them: a mismatch Imperva (Coles) refuses on the first request.
 */
export function navigationClientHints(override: UserAgentOverride): HeaderList {
  const metadata = override.userAgentMetadata
  return [
    ['sec-ch-ua', metadata.brands.map(({ brand, version }) => `"${brand}";v="${version}"`).join(', ')],
    ['sec-ch-ua-mobile', metadata.mobile ? '?1' : '?0'],
    ['sec-ch-ua-platform', `"${metadata.platform}"`],
  ]
}

/**
 * A request's headers as Chrome would order them: a navigation (`mainFrame`, `subFrame`) that
 * lacks client hints gets `hints` first, and Accept-Language goes last, after Accept-Encoding,
 * where Chrome's network stack puts it (Electron's session language puts it after User-Agent).
 * Everything else keeps its place. Electron keeps the object's key order on the wire.
 */
export function chromeRequestHeaders(
  resourceType: string,
  headers: Readonly<Record<string, string>>,
  hints: HeaderList,
): Record<string, string> {
  const names = Object.keys(headers)
  const has = (name: string) => names.some((n) => n.toLowerCase() === name)
  const out: Record<string, string> = {}
  if ((resourceType === 'mainFrame' || resourceType === 'subFrame') && !has('sec-ch-ua')) {
    for (const [name, value] of hints) out[name] = value
  }
  let language: [string, string] | null = null
  for (const name of names) {
    const value = headers[name] as string
    if (name.toLowerCase() === 'accept-language') language = [name, value]
    else out[name] = value
  }
  if (language !== null) out[language[0]] = language[1]
  return out
}

function chromeMajor(chromeVersion: string): number {
  const major = /^(\d+)\./.exec(chromeVersion)?.[1]
  if (major === undefined) throw new ValetError('manifest', 'invalid')
  return Number(major)
}
