// A port of packages/core/src/approvals.ts, phone side: parse the request text the Mac sent, and
// build the decision the phone signs. The phone never builds or re-serialises a request; it renders
// from the parsed text and signs over that text's digest (docs/agent-run-security.md#what-a-card-shows).

import Foundation

public enum ApprovalKind: String, CaseIterable, Sendable {
  case adapterInstall = "adapter-install"
  case secretGrant = "secret-grant"
  case credentialGrant = "credential-grant"
  case toolEnable = "tool-enable"
  case agentAccess = "agent-access"
  case remoteClient = "remote-client"
  case setting
  case authoringSession = "authoring-session"
  case browserGrant = "browser-grant"
  case siteSignIn = "site-sign-in"
  case privateNetwork = "private-network"
  case irreversibleCall = "irreversible-call"
  case resume
  case devicePair = "device-pair"

  /// KIND_TIER in core.
  public var tier: String { self == .irreversibleCall ? "approve-each-use" : "approve" }

  /// APPROVAL_TTL_MS in core, in seconds.
  public var ttl: TimeInterval {
    switch self {
    case .adapterInstall, .secretGrant, .credentialGrant, .toolEnable, .agentAccess, .setting: return 24 * 3600
    case .remoteClient, .resume: return 10 * 60
    case .authoringSession, .browserGrant, .siteSignIn, .privateNetwork: return 30 * 60
    case .irreversibleCall: return 2 * 60
    case .devicePair: return 5 * 60
    }
  }
}

public enum Risk: String, Sendable, Comparable {
  case low, medium, high, critical
  var rank: Int { [.low: 0, .medium: 1, .high: 2, .critical: 3][self]! }
  public static func < (a: Risk, b: Risk) -> Bool { a.rank < b.rank }
}

public struct PermissionChange: Equatable, Sendable {
  public static let areas = [
    "navigation", "egress", "auth-frames", "secret", "secret-origins", "messages-sender", "requests", "tool",
    "side-effect", "session-cookies", "session-storage", "setting", "limits", "sandbox-mode", "sandbox-exception",
    "auth-steps", "probe", "runtime", "private-network", "credential",
  ]
  public let area: String
  public let change: String
  public let items: [String]
  public let risk: Risk

  static func parse(_ value: JSONValue, _ path: String) throws -> PermissionChange {
    let f = try Fields(value, path: path, required: ["area", "change", "items", "risk"])
    return PermissionChange(
      area: try f.oneOf("area", areas),
      change: try f.oneOf("change", ["added", "removed", "widened", "narrowed"]),
      items: try f.displays("items", min: 1, max: 50, itemMax: 200),
      risk: Risk(rawValue: try f.oneOf("risk", ["low", "medium", "high", "critical"]))!
    )
  }
}

public enum ApprovalSubject: Equatable, Sendable {
  public struct AdapterInstall: Equatable, Sendable {
    public let adapterId, adapterName, version, adapterHash, packageHash: String
    public let previousHash: String?
    public let source: String
    public let inheritsSession: Bool
    public let references: [String]
    public let changes: [PermissionChange]
    public let unsandboxed: Bool
  }
  public struct SecretGrant: Equatable, Sendable {
    public let adapterId, adapterHash, secret: String
    public let fields: [String]
    public let provider, itemTitle, itemFingerprint: String
    public let origins: [String]
  }
  /// Secrets v2: a credential an adapter's code uses outside a browser login.
  public struct CredentialGrant: Equatable, Sendable {
    public let adapterId, adapterHash, credential, kind, custody, provider, itemTitle, itemFingerprint: String
    public let targets: [String]
    /// The Mac's sentence for the card (core's describeCredentialUse).
    public let description: String
  }
  public struct ToolEnable: Equatable, Sendable {
    public let adapterId, adapterHash, tool, scope: String
    public let clientId: String?
    public let sideEffect: String
  }
  public struct RemoteClient: Equatable, Sendable {
    public let clientId, host: String
    public let sourceAddress: String?
    public let tools: [String]
    public let capabilities: [String]
    /// Accounts, calendars and lists ticked on the Mac's connect screen.
    public let items: [AccessItem]
  }
  /// One account, calendar or list of a Mac app, at the level an agent may use it.
  public struct AccessItem: Equatable, Sendable {
    public let app, id, label, level: String

    static func parse(_ value: JSONValue, _ path: String) throws -> AccessItem {
      let f = try Fields(value, path: path, required: ["app", "id", "label", "level"])
      return AccessItem(
        app: try f.oneOf("app", ["mail", "calendar", "reminders"]),
        id: try f.string("id", min: 1, max: 200),
        label: try f.display("label", max: 80),
        level: try f.oneOf("level", ["read", "edit"])
      )
    }
  }
  public struct AccessTool: Equatable, Sendable {
    public let adapterId, adapterHash, tool, label, sideEffect: String
  }
  /// What one agent gains in one go: a Save on the Mac, or the agent's own request.
  public struct AgentAccess: Equatable, Sendable {
    public let clientId: String
    public let items: [AccessItem]
    public let full: [String]
    public let tools: [AccessTool]
    public let capabilities: [String]
  }
  public struct Choice: Equatable, Sendable, Identifiable {
    public let value: String
    public let label: String
    public var id: String { value }
  }
  public struct Setting: Equatable, Sendable {
    public let scope: String
    public let adapterId: String?
    public let setting, label, from, to: String
    /// When the person picks the value on the card; the signed decision names the pick.
    public let choices: [Choice]?
  }
  public struct PrivateNetwork: Equatable, Sendable {
    public let adapterId, draftId, address: String
    public let port: Int?
    public let minutes: Int
  }
  public struct AuthoringSession: Equatable, Sendable {
    public let adapterId, draftId: String
    public let origins: [String]
    public let minutes: Int
  }
  /// A browser grant (docs/browser-grants.md): the draft's scratch browser signed in, read only.
  public struct BrowserGrant: Equatable, Sendable {
    public let adapterId, draftId: String
    public let origins: [String]
    /// The agent's own words: a claim.
    public let purpose: String
    public let mode: String
    public let minutes: Int
  }
  /// Sign in to a site with no adapter on this phone (docs/agent-browser.md#phone-sign-in): once
  /// approved, the phone opens `origin`, the person signs in there, and the phone sends that
  /// browser's cookies, sealed to the Mac.
  public struct SiteSignIn: Equatable, Sendable {
    public let siteId, origin: String
    /// The agent's own words: a claim.
    public let purpose: String
    public let minutes: Int
  }
  public struct IrreversibleCall: Equatable, Sendable {
    public let adapterId, adapterHash, tool, callId: String
    /// Which confirmation in the call this is: two in one call never share a request.
    public let confirmationId: String
    public let preview: [String]
    /// Only for a raw adapter's tool (the raw confirmation): Valet can't see what it sends.
    public let raw: RawReach?

    public init(adapterId: String, adapterHash: String, tool: String, callId: String, confirmationId: String, preview: [String], raw: RawReach? = nil) {
      self.adapterId = adapterId
      self.adapterHash = adapterHash
      self.tool = tool
      self.callId = callId
      self.confirmationId = confirmationId
      self.preview = preview
      self.raw = raw
    }
  }
  /// What a raw adapter's run can reach, from the Mac's copy of its approved manifest.
  public struct RawReach: Equatable, Sendable {
    /// Every `host:port` the run's tunnels reach.
    public let endpoints: [String]
    /// The entrusted credentials its code may be handed, by the manifest's names.
    public let credentials: [String]
    /// Folders its code may read, and read and write, as the manifest writes them.
    public let readFolders: [String]
    public let writeFolders: [String]
    /// False when `preview` isn't the whole input: then only the Mac may approve.
    public let inputComplete: Bool
  }
  public struct DevicePair: Equatable, Sendable {
    public let deviceId, deviceName, platform, confirmation: String
  }

  case adapterInstall(AdapterInstall)
  case secretGrant(SecretGrant)
  case credentialGrant(CredentialGrant)
  case toolEnable(ToolEnable)
  case agentAccess(AgentAccess)
  case remoteClient(RemoteClient)
  case setting(Setting)
  case authoringSession(AuthoringSession)
  case browserGrant(BrowserGrant)
  case siteSignIn(SiteSignIn)
  case privateNetwork(PrivateNetwork)
  case irreversibleCall(IrreversibleCall)
  case resume(from: String)
  case devicePair(DevicePair)
  /// A kind this build doesn't know, or a subject it can't read whole: only the request's own card
  /// (RequestCard) is shown. The name is the Mac's, kept for logs.
  case other(kind: String)

  static func parse(kind: ApprovalKind, _ value: JSONValue, _ path: String) throws -> ApprovalSubject {
    switch kind {
    case .adapterInstall:
      let f = try Fields(value, path: path, required: [
        "adapterId", "adapterName", "version", "adapterHash", "packageHash", "previousHash", "source",
        "inheritsSession", "references", "changes", "unsandboxed",
      ])
      let changes = try f.array("changes", max: 200, PermissionChange.parse)
      let references = try f.array("references", max: 10) { item, at -> String in
        guard let text = item.string else { throw SchemaError(at, "expected a string") }
        try Fields.check(text, at: at, pattern: nil, min: 0, max: 500)
        try Fields.checkHTTPS(text, at: at)
        return text
      }
      let subject = AdapterInstall(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        adapterName: try f.display("adapterName", max: 80),
        version: try f.string("version", pattern: Patterns.version),
        adapterHash: try f.string("adapterHash", pattern: Patterns.hash),
        packageHash: try f.string("packageHash", pattern: Patterns.hash),
        previousHash: try f.nullableString("previousHash", pattern: Patterns.hash),
        source: try f.oneOf("source", ["draft", "local-folder", "rollback", "builtin"]),
        inheritsSession: try f.bool("inheritsSession"),
        references: references,
        changes: changes,
        unsandboxed: try f.bool("unsandboxed")
      )
      // The refinement in core: a critical sandbox-mode line means unsandboxed.
      if !subject.unsandboxed, changes.contains(where: { $0.area == "sandbox-mode" && $0.risk == .critical }) {
        throw SchemaError(path, "a critical sandbox-mode line means unsandboxed")
      }
      return .adapterInstall(subject)
    case .secretGrant:
      let f = try Fields(value, path: path, required: [
        "adapterId", "adapterHash", "secret", "fields", "provider", "itemTitle", "itemFingerprint", "origins",
      ])
      let fields = try f.strings("fields", min: 1, max: 3)
      guard fields.allSatisfy({ ["username", "password", "otp"].contains($0) }) else {
        throw SchemaError("\(path).fields", "unknown field")
      }
      return .secretGrant(SecretGrant(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        adapterHash: try f.string("adapterHash", pattern: Patterns.hash),
        secret: try f.string("secret", pattern: Patterns.name),
        fields: fields,
        provider: try f.oneOf("provider", [
          "keychain-copy", "onepassword-service-account", "onepassword-desktop", "messages", "mail",
        ]),
        itemTitle: try f.display("itemTitle", max: 120),
        itemFingerprint: try f.string("itemFingerprint", pattern: "[0-9a-f]{16}"),
        origins: try f.strings("origins", min: 1, max: 10, pattern: Patterns.origin)
      ))
    case .credentialGrant:
      let f = try Fields(value, path: path, required: [
        "adapterId", "adapterHash", "credential", "kind", "custody", "provider", "itemTitle", "itemFingerprint",
        "targets", "description",
      ])
      let targets = try f.strings("targets", min: 1, max: 20, pattern: "[a-z0-9.:-]{1,106}")
      guard Set(targets).count == targets.count else { throw SchemaError("\(path).targets", "targets repeat") }
      let subject = CredentialGrant(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        adapterHash: try f.string("adapterHash", pattern: Patterns.hash),
        credential: try f.string("credential", pattern: "[a-z][a-z0-9_]{0,39}"),
        kind: try f.oneOf("kind", ["password", "token", "ssh-key"]),
        custody: try f.oneOf("custody", ["kept", "entrusted"]),
        provider: try f.oneOf("provider", [
          "keychain-copy", "onepassword-service-account", "onepassword-desktop", "valet-key",
        ]),
        itemTitle: try f.display("itemTitle", max: 120),
        itemFingerprint: try f.string("itemFingerprint", pattern: "[0-9a-f]{16}"),
        targets: targets,
        description: try f.display("description", max: 200)
      )
      if subject.provider == "valet-key", subject.kind != "ssh-key" {
        throw SchemaError(path, "a Valet-made key is an SSH key")
      }
      if subject.provider == "valet-key", subject.custody != "kept" {
        throw SchemaError(path, "a Valet-made key is never handed to adapter code")
      }
      return .credentialGrant(subject)
    case .toolEnable:
      let f = try Fields(value, path: path, required: [
        "adapterId", "adapterHash", "tool", "scope", "clientId", "sideEffect",
      ])
      return .toolEnable(ToolEnable(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        adapterHash: try f.string("adapterHash", pattern: Patterns.hash),
        tool: try f.string("tool", pattern: Patterns.name),
        scope: try f.oneOf("scope", ["local", "remote"]),
        clientId: try f.nullableString("clientId", pattern: Patterns.clientId),
        sideEffect: try f.oneOf("sideEffect", ["read", "write", "irreversible"])
      ))
    case .agentAccess:
      let f = try Fields(value, path: path, required: ["clientId", "items", "full", "tools", "capabilities"])
      let subject = AgentAccess(
        clientId: try f.string("clientId", pattern: Patterns.clientId),
        items: try f.array("items", max: 100, AccessItem.parse),
        full: try uniqueStrings(f.array("full", max: 2) { item, at in
          guard let text = item.string, ["calendar", "reminders"].contains(text) else {
            throw SchemaError(at, "not calendar or reminders")
          }
          return text
        }, path),
        tools: try f.array("tools", max: 100) { item, at in
          let t = try Fields(item, path: at, required: ["adapterId", "adapterHash", "tool", "label", "sideEffect"])
          return AccessTool(
            adapterId: try t.string("adapterId", pattern: Patterns.adapterId),
            adapterHash: try t.string("adapterHash", pattern: Patterns.hash),
            tool: try t.string("tool", pattern: Patterns.name),
            label: try t.display("label", max: 80),
            sideEffect: try t.oneOf("sideEffect", ["read", "write", "irreversible"])
          )
        },
        capabilities: try capabilities(f)
      )
      if subject.items.isEmpty, subject.full.isEmpty, subject.tools.isEmpty, subject.capabilities.isEmpty {
        throw SchemaError(path, "grants nothing")
      }
      return .agentAccess(subject)
    case .remoteClient:
      let f = try Fields(
        value, path: path, required: ["clientId", "host", "sourceAddress", "tools"], optional: ["capabilities", "items"]
      )
      return .remoteClient(RemoteClient(
        clientId: try f.string("clientId", pattern: Patterns.clientId),
        host: try f.string("host", pattern: "[a-z0-9.-]{1,253}"),
        sourceAddress: try f.nullableString("sourceAddress", pattern: Patterns.address),
        tools: try f.strings("tools", max: 200, pattern: Patterns.qualifiedTool),
        capabilities: try (f.has("capabilities") ? capabilities(f) : []),
        items: try (f.has("items") ? f.array("items", max: 100, AccessItem.parse) : [])
      ))
    case .setting:
      let f = try Fields(value, path: path, required: ["scope", "adapterId", "setting", "label", "from", "to"], optional: ["choices"])
      let choices: [Choice]? = try (f.has("choices") ? f.array("choices", min: 2, max: 50) { item, at in
        let c = try Fields(item, path: at, required: ["value", "label"])
        return Choice(value: try c.string("value", min: 1, max: 200), label: try c.display("label", max: 120))
      } : nil)
      return .setting(Setting(
        scope: try f.oneOf("scope", ["valet", "adapter"]),
        adapterId: try f.nullableString("adapterId", pattern: Patterns.adapterId),
        setting: try f.string("setting", pattern: Patterns.name),
        label: try f.display("label", max: 80),
        from: try f.display("from", max: 120),
        to: try f.display("to", max: 120),
        choices: choices
      ))
    case .authoringSession:
      let f = try Fields(value, path: path, required: ["adapterId", "draftId", "origins", "minutes"])
      return .authoringSession(AuthoringSession(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        draftId: try f.string("draftId", pattern: "[A-Za-z0-9_-]{1,40}"),
        origins: try f.strings("origins", min: 1, max: 10, pattern: Patterns.origin),
        minutes: try f.int("minutes", min: 1, max: 60)
      ))
    case .browserGrant:
      let f = try Fields(value, path: path, required: ["adapterId", "draftId", "origins", "purpose", "mode", "minutes"])
      return .browserGrant(BrowserGrant(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        draftId: try f.string("draftId", pattern: "[A-Za-z0-9_-]{1,40}"),
        origins: try f.strings("origins", min: 1, max: 10, pattern: Patterns.origin),
        purpose: try f.display("purpose", max: 200),
        mode: try f.string("mode", pattern: "read|full"),
        minutes: try f.int("minutes", min: 1, max: 120)
      ))
    case .siteSignIn:
      let f = try Fields(value, path: path, required: ["siteId", "origin", "purpose", "minutes"])
      return .siteSignIn(SiteSignIn(
        siteId: try f.string("siteId", pattern: Patterns.adapterId),
        origin: try f.string("origin", pattern: Patterns.origin),
        purpose: try f.display("purpose", max: 200),
        minutes: try f.int("minutes", min: 1, max: 120)
      ))
    case .privateNetwork:
      let f = try Fields(value, path: path, required: ["adapterId", "draftId", "address", "port", "minutes"])
      return .privateNetwork(PrivateNetwork(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        draftId: try f.string("draftId", pattern: "[A-Za-z0-9_-]{1,40}"),
        address: try f.string("address", pattern: Patterns.address),
        port: try (f.raw("port").isNull ? nil : f.int("port", min: 1, max: 65535)),
        minutes: try f.int("minutes", min: 1, max: 60)
      ))
    case .irreversibleCall:
      let f = try Fields(
        value, path: path, required: ["adapterId", "adapterHash", "tool", "callId", "confirmationId", "preview"],
        optional: ["raw"]
      )
      var raw: RawReach?
      if f.has("raw") {
        let r = try Fields(
          try f.raw("raw"), path: "\(path).raw",
          required: ["endpoints", "credentials", "readFolders", "writeFolders", "inputComplete"]
        )
        let endpoints = try r.strings("endpoints", min: 1, max: 30, pattern: "[a-z0-9._:-]{1,260}")
        let credentials = try r.strings("credentials", max: 8, pattern: Patterns.name)
        guard Set(endpoints).count == endpoints.count else { throw SchemaError("\(path).raw.endpoints", "endpoints repeat") }
        guard Set(credentials).count == credentials.count else {
          throw SchemaError("\(path).raw.credentials", "credentials repeat")
        }
        raw = RawReach(
          endpoints: endpoints, credentials: credentials,
          readFolders: try r.displays("readFolders", max: 200, itemMax: 200),
          writeFolders: try r.displays("writeFolders", max: 200, itemMax: 200),
          inputComplete: try r.bool("inputComplete")
        )
      }
      return .irreversibleCall(IrreversibleCall(
        adapterId: try f.string("adapterId", pattern: Patterns.adapterId),
        adapterHash: try f.string("adapterHash", pattern: Patterns.hash),
        tool: try f.string("tool", pattern: Patterns.name),
        callId: try f.string("callId", pattern: "[A-Za-z0-9_-]{1,80}"),
        confirmationId: try f.string("confirmationId", pattern: "cf_[A-Za-z0-9_-]{1,60}"),
        preview: try f.displays("preview", max: 20, itemMax: 200),
        raw: raw
      ))
    case .resume:
      let f = try Fields(value, path: path, required: ["from"])
      return .resume(from: try f.oneOf("from", ["paused", "lockdown"]))
    case .devicePair:
      let f = try Fields(value, path: path, required: ["deviceId", "deviceName", "platform", "confirmation"])
      return .devicePair(DevicePair(
        deviceId: try f.string("deviceId", pattern: Patterns.keyId),
        deviceName: try f.display("deviceName", max: 60),
        platform: try f.oneOf("platform", ["ios", "macos"]),
        confirmation: try f.string("confirmation", pattern: "[0-9]{6}")
      ))
    }
  }

  /// The capabilities a remote client or an access change grants: each at most once.
  static func capabilities(_ f: Fields) throws -> [String] {
    try uniqueStrings(f.array("capabilities", max: 2) { item, at in
      guard let text = item.string, ["see-valet", "ask-for-changes"].contains(text) else {
        throw SchemaError(at, "not a capability")
      }
      return text
    }, f.path)
  }

  static func uniqueStrings(_ items: [String], _ path: String) throws -> [String] {
    if Set(items).count != items.count { throw SchemaError(path, "each at most once") }
    return items
  }
}

public enum Requester: Equatable, Sendable {
  case agent(clientId: String, clientName: String)
  case person
  case app

  static func parse(_ value: JSONValue, _ path: String) throws -> Requester {
    guard let object = value.object, let kind = object.first(where: { $0.0 == "kind" })?.1.string else {
      throw SchemaError(path, "expected a requester")
    }
    switch kind {
    case "agent":
      let f = try Fields(value, path: path, required: ["kind", "clientId", "clientName"])
      return .agent(
        clientId: try f.string("clientId", pattern: Patterns.clientId),
        clientName: try f.display("clientName", max: 100)
      )
    case "person":
      _ = try Fields(value, path: path, required: ["kind"])
      return .person
    case "app":
      _ = try Fields(value, path: path, required: ["kind"])
      return .app
    default: throw SchemaError(path, "unknown requester kind")
    }
  }
}

/// Why a request exists, in the Mac's terms: the card's Because row.
public enum RequestContext: Equatable, Sendable {
  case repair(String), draft(String), follows(String), replaces(String)

  static func parse(_ value: JSONValue, _ path: String) throws -> RequestContext {
    guard let kind = value.object?.first(where: { $0.0 == "kind" })?.1.string else { throw SchemaError(path, "no kind") }
    switch kind {
    case "repair":
      return .repair(try Fields(value, path: path, required: ["kind", "repairId"]).string("repairId", pattern: "[A-Za-z0-9_-]{1,40}"))
    case "draft":
      return .draft(try Fields(value, path: path, required: ["kind", "draftId"]).string("draftId", pattern: "[A-Za-z0-9_-]{1,40}"))
    case "follows":
      return .follows(try Fields(value, path: path, required: ["kind", "requestId"]).string("requestId", pattern: Patterns.requestId))
    case "replaces":
      return .replaces(try Fields(value, path: path, required: ["kind", "requestId"]).string("requestId", pattern: Patterns.requestId))
    default: throw SchemaError(path, "unknown context")
    }
  }
}

/// What the card shows besides the subject, written by the Mac (CR-4). Inside the signed text.
/// `fromAdapter` is the adapter author's text: shown as "the adapter says", never as a headline.
public struct RequestDisplay: Equatable, Sendable {
  public var because: String?
  public var clientLabel: String?
  public var clientBadge: String?
  public var domain: String?
  public var followOns: [String]
  public var checks: [String]
  public var siteName: String?
  public var toolTitles: [String: String]
  /// The tests the agent wrote, as Valet ran them. Counted apart from `checks`, which are Valet's
  /// own, so an agent's passing tests never read as Valet's checks.
  public var agentTests: AgentTests?

  public struct AgentTests: Equatable, Sendable {
    public let passed: Int
    public let failed: Int

    public init(passed: Int, failed: Int) {
      self.passed = passed
      self.failed = failed
    }
  }

  public static let empty = RequestDisplay(
    because: nil, clientLabel: nil, clientBadge: nil, domain: nil, followOns: [], checks: [], siteName: nil, toolTitles: [:],
    agentTests: nil
  )

  /// `lenient`: keys a newer Mac added are skipped (the generic card's reading only).
  static func parse(_ value: JSONValue, _ path: String, lenient: Bool = false) throws -> RequestDisplay {
    let f = try Fields(value, path: path, required: [], optional: ["because", "client", "domain", "followOns", "checks", "agentTests", "fromAdapter"], ignoringUnknown: lenient)
    var d = RequestDisplay.empty
    if f.has("because") { d.because = try f.display("because", max: 200) }
    if f.has("client") {
      let c = try Fields(try f.raw("client"), path: "\(path).client", required: ["label", "badge"], ignoringUnknown: lenient)
      d.clientLabel = try c.display("label", max: 100)
      d.clientBadge = try c.oneOf("badge", ["local", "remote", "app", "person"])
    }
    if f.has("domain") { d.domain = try f.string("domain", pattern: "[a-z0-9.-]{1,253}") }
    if f.has("followOns") { d.followOns = try f.displays("followOns", max: 10, itemMax: 120) }
    if f.has("checks") { d.checks = try f.displays("checks", max: 20, itemMax: 200) }
    if f.has("agentTests") {
      let t = try Fields(try f.raw("agentTests"), path: "\(path).agentTests", required: ["passed", "failed"], ignoringUnknown: lenient)
      d.agentTests = AgentTests(passed: try t.int("passed", min: 0, max: 10_000), failed: try t.int("failed", min: 0, max: 10_000))
    }
    if f.has("fromAdapter") {
      let a = try Fields(try f.raw("fromAdapter"), path: "\(path).fromAdapter", required: [], optional: ["siteName", "toolTitles"], ignoringUnknown: lenient)
      if a.has("siteName") { d.siteName = try a.display("siteName", max: 80) }
      if a.has("toolTitles") {
        guard let entries = try a.raw("toolTitles").object else { throw SchemaError("\(path).toolTitles", "expected an object") }
        for (key, item) in entries {
          guard matches(key, Patterns.name), let title = item.string, DisplayText.isValid(title, max: 80) else {
            throw SchemaError("\(path).toolTitles", "bad entry")
          }
          d.toolTitles[key] = title
        }
      }
    }
    return d
  }
}

/// The card every request carries, ready to show (`requestCardSchema` in core). The phone shows it
/// only for a request it can't read whole; it builds its own, richer card for the rest. Keys this
/// build doesn't know are skipped: anything that changes what an answer means bumps `v`.
public struct RequestCard: Equatable, Sendable {
  public enum Tone: String, Sendable { case neutral, caution, strong }

  public struct Line: Equatable, Sendable {
    public let label: String?
    public let text: String
    public let tone: Tone
    /// Written by the agent or the adapter's author: shown as theirs.
    public let claim: Bool
  }

  /// What the person gives with a yes, besides Face ID.
  public enum Input: Equatable, Sendable {
    /// Nothing but Face ID (core's `none`).
    case plain
    case choice([ApprovalSubject.Choice])
    case code
  }

  public let kindWord: String
  public let title: String
  public let lines: [Line]
  public let input: Input
  public let phoneApprovable: Bool

  static func parse(_ value: JSONValue, _ path: String) throws -> RequestCard {
    let f = try Fields(
      value, path: path, required: ["v", "kindWord", "title", "lines", "input", "phoneApprovable"], ignoringUnknown: true
    )
    try f.literal("v", 1)
    let lines = try f.array("lines", max: 30) { item, at -> Line in
      let l = try Fields(item, path: at, required: ["text", "tone", "claim"], optional: ["label"], ignoringUnknown: true)
      guard let tone = Tone(rawValue: try l.string("tone")) else { throw SchemaError("\(at).tone", "unknown tone") }
      return Line(
        label: try (l.has("label") ? l.display("label", max: 40) : nil),
        text: try l.display("text", max: 300),
        tone: tone,
        claim: try l.bool("claim")
      )
    }
    let i = try Fields(try f.raw("input"), path: "\(path).input", required: ["kind"], optional: ["choices"], ignoringUnknown: true)
    let input: Input
    // An input this build doesn't know can't be given, so the card can't be answered here.
    switch try i.string("kind") {
    case "none": input = .plain
    case "code": input = .code
    case "choice":
      input = .choice(try i.array("choices", min: 2, max: 50) { item, at in
        let c = try Fields(item, path: at, required: ["value", "label"])
        return ApprovalSubject.Choice(value: try c.string("value", min: 1, max: 200), label: try c.display("label", max: 120))
      })
    default: throw SchemaError("\(path).input", "unknown input")
    }
    return RequestCard(
      kindWord: try f.display("kindWord", max: 40),
      title: try f.display("title", max: 160),
      lines: lines,
      input: input,
      phoneApprovable: try f.bool("phoneApprovable")
    )
  }
}

public struct ApprovalRequest: Equatable, Sendable {
  public let id: String
  public let macId: String
  /// Nil when this build doesn't know the kind (subject `.other`).
  public let kind: ApprovalKind?
  public let requester: Requester
  public let agentNote: String?
  public let createdAt: Date
  public let expiresAt: Date
  public let subject: ApprovalSubject
  public let context: RequestContext?
  public let display: RequestDisplay
  /// The Mac's ready-to-show card, when it sent one this build can read.
  public let card: RequestCard?
  /// True when only `card` could be read: the card is all the phone shows.
  public var isGeneric: Bool { if case .other = subject { return true } else { return false } }

  public static func parse(_ value: JSONValue) throws -> ApprovalRequest {
    let f = try Fields(value, path: "request", required: [
      "v", "id", "macId", "requester", "agentNote", "createdAt", "expiresAt", "kind", "tier", "subject",
    ], optional: ["context", "display", "card"])
    try f.literal("v", 1)
    guard let kind = ApprovalKind(rawValue: try f.string("kind")) else { throw SchemaError("request.kind", "unknown") }
    try f.literal("tier", kind.tier)
    let createdAt = try f.dateTime("createdAt")
    let expiresAt = try f.dateTime("expiresAt")
    guard expiresAt > createdAt else { throw SchemaError("request", "expires before created") }
    return ApprovalRequest(
      id: try f.string("id", pattern: Patterns.requestId),
      macId: try f.string("macId", pattern: Patterns.keyId),
      kind: kind,
      requester: try Requester.parse(try f.raw("requester"), "request.requester"),
      agentNote: try f.nullableDisplay("agentNote", max: 280),
      createdAt: createdAt,
      expiresAt: expiresAt,
      subject: try ApprovalSubject.parse(kind: kind, try f.raw("subject"), "request.subject"),
      context: try (f.has("context") ? RequestContext.parse(f.raw("context"), "request.context") : nil),
      display: try (f.has("display") ? RequestDisplay.parse(f.raw("display"), "request.display") : .empty),
      // A card this build can't read doesn't spoil a request it can: the subject is shown instead.
      card: f.has("card") ? (try? RequestCard.parse(f.raw("card"), "request.card")) : nil
    )
  }

  /// A request this build can't read whole (a kind, a field or a value added since it was built),
  /// read for its card alone (docs/approval-broker.md#the-generic-card). The parts the phone acts
  /// on are checked as strictly as ever: the ids, the times, who asked, and the card's own text.
  /// Everything else is left to the Mac, which checks any answer against the request it made.
  /// Throws if there is no card this build can read: then the app needs an update.
  public static func parseGeneric(_ value: JSONValue) throws -> ApprovalRequest {
    let f = try Fields(value, path: "request", required: [
      "v", "id", "macId", "requester", "agentNote", "createdAt", "expiresAt", "kind", "card",
    ], optional: ["context", "display"], ignoringUnknown: true)
    try f.literal("v", 1)
    let kindName = try f.string("kind", pattern: "[a-z][a-z0-9-]{0,63}")
    let createdAt = try f.dateTime("createdAt")
    let expiresAt = try f.dateTime("expiresAt")
    guard expiresAt > createdAt else { throw SchemaError("request", "expires before created") }
    return ApprovalRequest(
      id: try f.string("id", pattern: Patterns.requestId),
      macId: try f.string("macId", pattern: Patterns.keyId),
      kind: nil,
      requester: try Requester.parse(try f.raw("requester"), "request.requester"),
      agentNote: try f.nullableDisplay("agentNote", max: 280),
      createdAt: createdAt,
      expiresAt: expiresAt,
      subject: .other(kind: kindName),
      // The Mac's Because row and the asker's label, when this build can read them; else left out.
      context: f.has("context") ? (try? RequestContext.parse(f.raw("context"), "request.context")) : nil,
      display: (f.has("display") ? (try? RequestDisplay.parse(f.raw("display"), "request.display", lenient: true)) : nil) ?? .empty,
      card: try RequestCard.parse(try f.raw("card"), "request.card")
    )
  }

  /// `approvableOn` in core: pairing, anything critical in an install and a raw call the card can't show whole are Mac only.
  public var approvableOnPhone: Bool {
    switch subject {
    // Pairing, and lifting a pause or lockdown: a stolen phone must not undo the person's own stop.
    case .devicePair, .resume: return false
    case let .adapterInstall(install):
      return !(install.unsandboxed || install.changes.contains { $0.risk == .critical })
    // A raw call whose input the card can't show whole: only the Mac shows all of it.
    case let .irreversibleCall(call):
      return call.raw?.inputComplete ?? true
    // Only the Mac's word for it; the Mac checks again, by its own rules, before using an answer.
    case .other: return card?.phoneApprovable ?? false
    default: return true
    }
  }
}

/// What a device signs to approve (`approvalDecisionSchema`). Only approvals are signed.
public struct ApprovalDecision: Equatable, Sendable {
  public let macId: String
  public let requestId: String
  public let requestDigest: String
  public let deviceId: String
  public let decidedAt: Date
  /// The value picked on a card that offers choices.
  public let choice: String?
  /// A remote client's consent: the code the person typed from their browser.
  public let typedCode: String?

  public init(
    macId: String, requestId: String, requestDigest: String, deviceId: String, decidedAt: Date, choice: String? = nil,
    typedCode: String? = nil
  ) {
    self.macId = macId
    self.requestId = requestId
    self.requestDigest = requestDigest
    self.deviceId = deviceId
    self.decidedAt = decidedAt
    self.choice = choice
    self.typedCode = typedCode
  }

  /// The payload text, in the same canonical form `decisionPayload` writes in core.
  public var payload: String {
    var entries: [(String, JSONValue)] = [
      ("v", .number("1")),
      ("decision", .string("approve")),
      ("macId", .string(macId)),
      ("requestId", .string(requestId)),
      ("requestDigest", .string(requestDigest)),
      ("deviceId", .string(deviceId)),
      ("decidedAt", .string(ISOTime.format(decidedAt))),
    ]
    if let choice { entries.append(("choice", .string(choice))) }
    if let typedCode { entries.append(("typedCode", .string(typedCode))) }
    return JSON.canonical(.object(entries))
  }

  public static func parse(_ text: String) throws -> ApprovalDecision {
    let f = try Fields(try JSON.parse(text), path: "decision", required: [
      "v", "decision", "macId", "requestId", "requestDigest", "deviceId", "decidedAt",
    ], optional: ["choice", "typedCode"])
    try f.literal("v", 1)
    try f.literal("decision", "approve")
    return ApprovalDecision(
      macId: try f.string("macId", pattern: Patterns.keyId),
      requestId: try f.string("requestId", pattern: Patterns.requestId),
      requestDigest: try f.string("requestDigest", pattern: Patterns.hash),
      deviceId: try f.string("deviceId", pattern: Patterns.keyId),
      decidedAt: try f.dateTime("decidedAt"),
      choice: try f.optionalString("choice", max: 200),
      typedCode: try f.optionalString("typedCode", pattern: Patterns.consentCode)
    )
  }
}

/// What a passkey's signature covers besides a change to the account's list (core's
/// `rosterWebAuthnSchema`, step 4d): which passkey, and WebAuthn's two byte strings, base64url.
public struct WebAuthnAssertion: Equatable, Sendable {
  public let credentialId: String
  public let authenticatorData: String
  public let clientDataJSON: String

  public init(credentialId: String, authenticatorData: String, clientDataJSON: String) {
    self.credentialId = credentialId
    self.authenticatorData = authenticatorData
    self.clientDataJSON = clientDataJSON
  }

  public var json: JSONValue {
    .object([
      ("credentialId", .string(credentialId)), ("authenticatorData", .string(authenticatorData)),
      ("clientDataJSON", .string(clientDataJSON)),
    ])
  }

  public static func parse(_ value: JSONValue, _ path: String) throws -> WebAuthnAssertion {
    let f = try Fields(value, path: path, required: ["credentialId", "authenticatorData", "clientDataJSON"])
    return WebAuthnAssertion(
      credentialId: try f.string("credentialId", pattern: Patterns.base64url, min: 16, max: 512),
      authenticatorData: try f.string("authenticatorData", pattern: Patterns.base64url, min: 50, max: 1024),
      clientDataJSON: try f.string("clientDataJSON", pattern: Patterns.base64url, min: 16, max: 2048)
    )
  }
}

/// Text someone signed, with the signature over `<domain>\n<payload>` (`signedTextSchema`). A
/// change to the account's list that a passkey signed also carries the passkey's assertion.
public struct SignedText: Equatable, Sendable {
  public let payload: String
  public let signature: String
  public let webauthn: WebAuthnAssertion?

  public init(payload: String, signature: String, webauthn: WebAuthnAssertion? = nil) {
    self.payload = payload
    self.signature = signature
    self.webauthn = webauthn
  }

  public var json: JSONValue {
    var fields: [(String, JSONValue)] = [("payload", .string(payload)), ("signature", .string(signature))]
    if let webauthn { fields.append(("webauthn", webauthn.json)) }
    return .object(fields)
  }

  /// `signedTextSchema`, strict. `webauthn` only where the schema allows it: a change to the
  /// account's list (`signedRosterChangeSchema`).
  public static func parse(_ value: JSONValue, _ path: String, allowWebAuthn: Bool = false) throws -> SignedText {
    let f = try Fields(
      value, path: path, required: ["payload", "signature"], optional: allowWebAuthn ? ["webauthn"] : []
    )
    let signature = try f.string("signature", pattern: Patterns.base64url, max: 100)
    guard Base64URL.decode(signature)?.count == 64 else { throw SchemaError("\(path).signature", "must be 64 bytes") }
    let webauthn = f.has("webauthn") ? try WebAuthnAssertion.parse(try f.raw("webauthn"), "\(path).webauthn") : nil
    return SignedText(payload: try f.string("payload", min: 2, max: 64 * 1024), signature: signature, webauthn: webauthn)
  }
}
