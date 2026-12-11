import XCTest

@testable import ValetCrypto
@testable import ValetFakes
@testable import ValetPhoneCore
@testable import ValetProtocol

final class TestClock: @unchecked Sendable {
  var now = Date()
  var uptime: TimeInterval = 1000
  var clock: PhoneClock { PhoneClock(now: { [unowned self] in self.now }, uptime: { [unowned self] in self.uptime }) }
  func advance(_ seconds: TimeInterval) {
    now = now.addingTimeInterval(seconds)
    uptime += seconds
  }
}

@MainActor
final class PhoneModelTests: XCTestCase {
  var world: FakeWorld!
  var model: PhoneModel!
  var store: MemoryPhoneStore!
  var time: TestClock!
  var keys: SoftwareDeviceKeys!

  func setUp(_ scenario: FakeWorld.Scenario, pair: Bool = true) {
    world = FakeWorld(scenario, autoDeliver: false)
    store = MemoryPhoneStore()
    time = TestClock()
    keys = SoftwareDeviceKeys()
    let keys = self.keys!
    model = PhoneModel(
      transport: world.relay, store: store, clock: time.clock,
      keys: PhoneModel.Keys(make: { keys }, load: { _ in keys })
    )
    if pair {
      world.pair(model)
      world.relay.drain()
      world.post()
      world.relay.drain()
      time.advance(2)
    }
  }

  func card(_ prefix: String) -> CardEntry? { model.cards.first { $0.id.hasPrefix(prefix) } }

  // MARK: J1

  func testReadsTheAccountTheMacSaysTheyAreOn() throws {
    setUp(.quiet)
    XCTAssertNil(model.status?.account)
    world.mac.account = (hub: "https://valet.example", accountId: "acct_0123456789abcdef")
    world.mac.sendStatus()
    world.relay.drain()
    XCTAssertEqual(model.status?.account?.hub, "https://valet.example")
    XCTAssertEqual(model.status?.account?.accountId, "acct_0123456789abcdef")
  }

  func testSendsItsPushTokenOnceConnectedAndAgainWhenItChanges() throws {
    setUp(.quiet)
    let token = String(repeating: "ab", count: 32)
    model.pushToken = token
    world.relay.drain()
    XCTAssertEqual(world.relay.pushTokens, [token])
    // A reconnect sends it again: the Mac may have lost it.
    model.disconnect()
    model.connect()
    world.relay.drain()
    XCTAssertEqual(world.relay.pushTokens, [token, token])
    // Not hex: never sent.
    model.pushToken = "not a token"
    world.relay.drain()
    XCTAssertEqual(world.relay.pushTokens.count, 2)
  }

  func testPairsEndToEnd() throws {
    setUp(.quiet)
    XCTAssertEqual(model.phase, .paired)
    XCTAssertEqual(world.mac.events, [.paired(deviceId: keys.publicKeys.deviceId)])
    XCTAssertTrue(model.connected)
    XCTAssertTrue(model.macOnline)
    XCTAssertEqual(model.macName, world.mac.name)
    XCTAssertEqual(model.status?.agents.map(\.label), ["Claude Code", "Claude app"])
    XCTAssertNotNil(store.state?.recordPayload)
  }

  func testShowsTheSameCodeAsTheMac() {
    setUp(.quiet, pair: false)
    world.mac.autoConfirmPairing = false
    world.pair(model)
    world.relay.drain()
    guard case let .pairing(.code(code)) = model.phase else { return XCTFail("no code: \(model.phase)") }
    XCTAssertEqual(code, world.mac.pairingCode)
    world.mac.confirmPairingAtMac()
    world.relay.drain()
    XCTAssertEqual(model.phase, .paired)
  }

  func testWrongCodeAtTheMacPairsNothing() {
    setUp(.quiet, pair: false)
    world.mac.autoConfirmPairing = false
    world.pair(model)
    world.relay.drain()
    world.mac.rejectPairingAtMac()
    world.relay.drain()
    XCTAssertEqual(model.phase, .pairing(.failed(.abandoned)))
    XCTAssertNil(store.state)
  }

  func testRefusesAnExpiredOrForeignCode() {
    setUp(.quiet, pair: false)
    model.pair(qr: "https://example.com/not-valet", name: "iPhone")
    XCTAssertEqual(model.phase, .pairing(.failed(.notACode)))
    model.pair(qr: world.mac.pairingQR(relay: world.relay.origin, expiresIn: -120), name: "iPhone")
    XCTAssertEqual(model.phase, .pairing(.failed(.expired)))
  }

  func testAForgedPairingResultIsRefused() {
    setUp(.quiet, pair: false)
    world.relay.tamperToPhone = { text in
      guard text.contains("pairing-result") else { return text }
      // A relay can't seal for the QR's secret: swap in its own bytes.
      return text.replacingOccurrences(of: "\"ct\":\"", with: "\"ct\":\"AAAA")
    }
    world.pair(model)
    world.relay.drain()
    XCTAssertEqual(model.phase, .pairing(.failed(.abandoned)))
  }

  // MARK: J4

  func testApprovesAnInstallWithASignatureTheMacAccepts() async throws {
    setUp(.install)
    let entry = try XCTUnwrap(card("7B3F"))
    XCTAssertEqual(entry.card.title, "Install an adapter for yahoo.com")
    XCTAssertEqual(entry.card.askedBy, "Asked by Claude Code")
    XCTAssertEqual(entry.card.because, "Draft draft-7b3f")
    try await model.approve(entry.id)
    XCTAssertEqual(keys.reasons, [entry.card.faceIDReason])
    XCTAssertFalse(entry.card.faceIDReason.contains("Yahoo Finance"), "the agent's adapter name never reaches Face ID")
    XCTAssertEqual(card("7B3F")?.state, .sending)
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .approvedHere)
    XCTAssertEqual(world.mac.events.last, .approved(requestId: entry.id, deviceId: keys.publicKeys.deviceId, choice: nil))
  }

  // MARK: Requests newer than this build

  /// The Mac adds kinds and fields faster than the app is reinstalled: an unknown kind shows the
  /// card the Mac sent with it, and can be answered, instead of "couldn't read".
  func testAKindThisBuildDoesntKnowShowsTheMacsCardAndCanBeApproved() async throws {
    setUp(.quiet)
    let unreadable = model.unreadable
    world.mac.ask(.future(id: "9A1Bxxxxxxxxxxxxxxxxxx"))
    world.relay.drain()
    time.advance(2)
    let entry = try XCTUnwrap(card("9A1B"), "an unknown kind still gets a card")
    XCTAssertEqual(model.unreadable, unreadable)
    XCTAssertFalse(model.needsUpdate)
    XCTAssertNil(entry.card.kind)
    XCTAssertEqual(entry.card.kindWord, "Share")
    XCTAssertEqual(entry.card.title, "Share a calendar")
    XCTAssertEqual(entry.card.tone, .strong)
    XCTAssertEqual(entry.card.riskLine, "Others will see every event in it.")
    XCTAssertTrue(entry.card.rows.contains { $0.marker == "Calendar" && $0.text == "Family" && !$0.isClaim })
    XCTAssertTrue(entry.card.rows.contains { $0.marker == "With" && $0.text.contains("sam@example.com") && $0.isClaim })
    XCTAssertEqual(entry.card.agentWords, "Sharing the family calendar so I can plan pick-ups.")
    XCTAssertEqual(entry.card.askedBy, "Asked by Claude app", "a display block with a newer key is still read")
    XCTAssertNil(entry.card.macOnlyReason)
    XCTAssertFalse(entry.card.faceIDReason.contains("sam@example.com"), "nothing the agent wrote reaches Face ID")
    XCTAssertEqual(model.approveBlocker(entry.id, readTicked: false, typedCode: nil), .needsReadTick)
    try await model.approve(entry.id, readTicked: true)
    world.relay.drain()
    XCTAssertEqual(card("9A1B")?.state, .approvedHere)
    XCTAssertEqual(world.mac.events.last, .approved(requestId: entry.id, deviceId: keys.publicKeys.deviceId, choice: nil))
  }

  func testAnUnknownKindTheMacKeepsForItselfCantBeApprovedHere() async throws {
    setUp(.quiet)
    world.mac.ask(.future(id: "9A1Cxxxxxxxxxxxxxxxxxx", phoneApprovable: false))
    world.relay.drain()
    time.advance(2)
    let entry = try XCTUnwrap(card("9A1C"))
    XCTAssertNotNil(entry.card.macOnlyReason)
    XCTAssertEqual(model.approveBlocker(entry.id, readTicked: true, typedCode: nil), .macOnly)
    model.decline(entry.id, note: nil)
    world.relay.drain()
    XCTAssertEqual(card("9A1C")?.state, .declinedHere, "declining works for any card")
  }

  func testAnUnknownKindsPickIsSignedAndChecked() async throws {
    setUp(.quiet)
    let choices: JSONValue = .object([("kind", .string("choice")), ("choices", .array([
      .object([("value", .string("read")), ("label", .string("See events"))]),
      .object([("value", .string("edit")), ("label", .string("Change events"))]),
    ]))])
    world.mac.ask(.future(id: "9A1Dxxxxxxxxxxxxxxxxxx", input: choices))
    world.relay.drain()
    time.advance(2)
    let entry = try XCTUnwrap(card("9A1D"))
    XCTAssertEqual(entry.card.choices?.map(\.value), ["read", "edit"])
    try await model.approve(entry.id, readTicked: true, choice: "read")
    world.relay.drain()
    XCTAssertEqual(world.mac.events.last, .approved(requestId: entry.id, deviceId: keys.publicKeys.deviceId, choice: "read"))
  }

  func testAKnownKindWithANewFieldFallsBackToTheMacsCard() throws {
    setUp(.quiet)
    var request = FakeRequest.session(id: "9A1Exxxxxxxxxxxxxxxxxx")
    if case var .object(fields) = request.subject {
      fields.append(("tabs", .number("3")))
      request.subject = .object(fields)
    }
    request.card = FakeRequest.card(
      kindWord: "Signed-in session", title: "Let an agent use your signed-in woolworths",
      lines: [(nil, "For 30 minutes, to build or repair the adapter.", "caution", false)]
    )
    world.mac.ask(request)
    world.relay.drain()
    let entry = try XCTUnwrap(card("9A1E"))
    XCTAssertEqual(entry.card.title, "Let an agent use your signed-in woolworths")
    XCTAssertNil(entry.card.kind, "a subject this build can't read whole is shown from the Mac's card")
    XCTAssertEqual(entry.card.askedBy, "Asked by Claude Code", "the display block is still read when it can be")
  }

  func testAnUnknownKindWithNoCardStillAsksForAnUpdate() {
    setUp(.quiet)
    var request = FakeRequest.future(id: "9A1Fxxxxxxxxxxxxxxxxxx")
    request.card = nil
    world.mac.ask(request)
    world.relay.drain()
    XCTAssertNil(card("9A1F"))
    XCTAssertTrue(model.needsUpdate)
  }

  func testFaceIDFailureSendsNothing() async throws {
    setUp(.install)
    keys.presence = { _ in false }
    let entry = try XCTUnwrap(card("7B3F"))
    do {
      try await model.approve(entry.id)
      XCTFail("approved without Face ID")
    } catch {
      XCTAssertEqual(error as? ApproveRefusal, .faceIDFailed)
    }
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .waiting)
    XCTAssertFalse(world.mac.events.contains { if case .approved = $0 { return true } else { return false } })
  }

  func testDeclineIsOneTapWithANote() throws {
    setUp(.install)
    let entry = try XCTUnwrap(card("7B3F"))
    model.decline(entry.id, note: "Not now")
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .declinedHere)
    XCTAssertEqual(world.mac.events.last, .declined(requestId: entry.id, note: "Not now"))
    XCTAssertTrue(keys.reasons.isEmpty, "declining never asks for Face ID")
  }

  func testMacOnlyCardsCantBeApprovedHere() async throws {
    setUp(.cards)
    let unsandboxed = try XCTUnwrap(card("1D99"))
    XCTAssertEqual(unsandboxed.card.tone, .strong)
    XCTAssertNotNil(unsandboxed.card.macOnlyReason)
    XCTAssertEqual(model.approveBlocker(unsandboxed.id, readTicked: true, typedCode: nil), .macOnly)
    do {
      try await model.approve(unsandboxed.id, readTicked: true)
      XCTFail("approved a Mac-only card")
    } catch {
      XCTAssertEqual(error as? ApproveRefusal, .macOnly)
    }
    XCTAssertTrue(keys.reasons.isEmpty)
  }

  func testCredentialCardsSayWhoHoldsTheValueAndCanBeApprovedHere() async throws {
    setUp(.quiet)
    world.mac.ask(.credential(id: "3C7Exxxxxxxxxxxxxxxxxx"))
    world.mac.ask(.credential(id: "3C7Fxxxxxxxxxxxxxxxxxx", entrusted: true))
    world.relay.drain()
    time.advance(2)
    let kept = try XCTUnwrap(card("3C7E"))
    XCTAssertEqual(kept.card.kindWord, "Credential")
    XCTAssertEqual(kept.card.tone, .strong)
    XCTAssertTrue(kept.card.riskLine.contains("never sees it"), kept.card.riskLine)
    XCTAssertNil(kept.card.macOnlyReason, "a credential is approvable on the phone, raw adapters included")
    let entrusted = try XCTUnwrap(card("3C7F"))
    XCTAssertTrue(entrusted.card.riskLine.contains("own code gets the value"), entrusted.card.riskLine)
    XCTAssertNil(entrusted.card.macOnlyReason)
    XCTAssertTrue(entrusted.card.rows.contains { $0.marker == "Handed over for" && $0.text == "imap.mail.me.com:993" })
    XCTAssertEqual(model.approveBlocker(entrusted.id, readTicked: false, typedCode: nil), .needsReadTick)
    try await model.approve(entrusted.id, readTicked: true)
    world.relay.drain()
    XCTAssertEqual(card("3C7F")?.state, .approvedHere)
  }

  func testStrongCardsNeedTheReadTick() async throws {
    setUp(.cards)
    let confirm = try XCTUnwrap(card("8F20"))
    XCTAssertEqual(confirm.card.tone, .strong)
    XCTAssertEqual(confirm.card.approveLabel, "Confirm with Face ID")
    XCTAssertEqual(model.approveBlocker(confirm.id, readTicked: false, typedCode: nil), .needsReadTick)
    try await model.approve(confirm.id, readTicked: true)
    world.relay.drain()
    XCTAssertEqual(card("8F20")?.state, .approvedHere)
  }

  func testARawConfirmationShowsTheInputAndEverythingTheRunReaches() async throws {
    setUp(.raw)
    let entry = try XCTUnwrap(card("8F21"))
    let c = entry.card
    XCTAssertEqual(c.kind, .irreversibleCall)
    XCTAssertEqual(c.kindWord, "Confirm \u{00B7} own code")
    XCTAssertEqual(c.title, "Confirm: delete_folder (nas-files)")
    XCTAssertEqual(c.tone, .strong)
    XCTAssertEqual(c.riskLine, "This can't be undone, and Valet can't see what this adapter sends.")
    // The credential it may be given, and (an agent's call with no context) "not linked to anything".
    XCTAssertEqual(c.moreRisks, 2)
    XCTAssertTrue(c.becauseIsCaution)
    // The input is the agent's, so it is shown as a claim; what the run reaches is the Mac's own.
    XCTAssertEqual(c.rows.filter { $0.marker == "Input" }.map(\.text), ["{", "\"path\": \"/photos/2024\"", "}"])
    XCTAssertTrue(c.rows.filter { $0.marker == "Input" }.allSatisfy(\.isClaim))
    let reach = try XCTUnwrap(c.rows.first { $0.marker == "Can reach" })
    XCTAssertEqual(reach.text, "nas.example.com:443, 192.168.1.20:5001")
    XCTAssertFalse(reach.isClaim)
    XCTAssertEqual(c.rows.first { $0.marker == "May get" }?.text, "nas_token")
    XCTAssertFalse(c.rows.contains { $0.marker == "Sends" }, "nothing says what it sends: Valet can't see it")
    XCTAssertFalse(c.rows.contains { $0.marker == "Not shown" })
    XCTAssertEqual(c.rows.first { $0.marker == "Can read" }?.text, "~/Documents/NAS")
    XCTAssertFalse(c.rows.contains { $0.marker == "Can change" })
    XCTAssertNil(c.macOnlyReason)
    XCTAssertFalse(c.faceIDReason.contains("Delete folder"), "the adapter's title for the tool never reaches Face ID")
    XCTAssertEqual(model.approveBlocker(entry.id, readTicked: false, typedCode: nil), .needsReadTick)
    try await model.approve(entry.id, readTicked: true)
    world.relay.drain()
    XCTAssertEqual(card("8F21")?.state, .approvedHere)
    XCTAssertEqual(world.mac.events.last, .approved(requestId: entry.id, deviceId: keys.publicKeys.deviceId, choice: nil))
  }

  func testARawConfirmationThePhoneCantShowWholeIsMacOnly() async throws {
    setUp(.raw)
    let entry = try XCTUnwrap(card("8F22"))
    XCTAssertEqual(entry.card.macOnlyReason, "Do this on your Mac. Only your Mac can show this input whole.")
    XCTAssertTrue(entry.card.rows.contains { $0.marker == "Not shown" })
    XCTAssertEqual(model.approveBlocker(entry.id, readTicked: true, typedCode: nil), .macOnly)
    do {
      try await model.approve(entry.id, readTicked: true)
      XCTFail("approved a raw call the phone can't show whole")
    } catch {
      XCTAssertEqual(error as? ApproveRefusal, .macOnly)
    }
    XCTAssertTrue(keys.reasons.isEmpty)
    // Declining still works here: it only tightens.
    model.decline(entry.id, note: nil)
    world.relay.drain()
    XCTAssertEqual(card("8F22")?.state, .declinedHere)
  }

  func testARawConfirmationWithNoCredentialSaysSo() throws {
    let text = """
      {"adapterId":"nas-files","adapterHash":"\(String(repeating: "a", count: 64))","callId":"c1","confirmationId":"cf_1","preview":["x"],"raw":{"credentials":[],"endpoints":["nas.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":["~/Downloads/NAS"]},"tool":"delete_folder"}
      """
    let subject = try ApprovalSubject.parse(kind: .irreversibleCall, try JSON.parse(text), "subject")
    guard case let .irreversibleCall(call) = subject else { return XCTFail("not a call") }
    XCTAssertEqual(call.raw, ApprovalSubject.RawReach(
      endpoints: ["nas.example.com:443"], credentials: [], readFolders: [], writeFolders: ["~/Downloads/NAS"], inputComplete: true
    ))
  }

  func testARawBlockTheMacWouldNeverSendIsRefused() throws {
    let hash = String(repeating: "a", count: 64)
    let base = #"{"adapterId":"nas-files","adapterHash":"HASH","callId":"c1","confirmationId":"cf_1","preview":["x"],"raw":RAW,"tool":"delete_folder"}"#
      .replacingOccurrences(of: "HASH", with: hash)
    for raw in [
      #"{"credentials":[],"endpoints":[],"inputComplete":true,"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443","a.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":["t","t"],"endpoints":["a.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":[],"endpoints":["A.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":["Token"],"endpoints":["a.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443"],"readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443"],"inputComplete":true,"readFolders":[]}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443"],"inputComplete":true,"readFolders":[],"writeFolders":[],"extra":1}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443"],"inputComplete":"yes","readFolders":[],"writeFolders":[]}"#,
      #"{"credentials":[],"endpoints":["a.example.com:443"],"inputComplete":true,"readFolders":["~/x\u200b"],"writeFolders":[]}"#,
    ] {
      let text = base.replacingOccurrences(of: "RAW", with: raw)
      XCTAssertThrowsError(try ApprovalSubject.parse(kind: .irreversibleCall, try JSON.parse(text), "subject"), raw)
    }
  }

  func testConnectNeedsTheTypedCodeAndTheMacChecksIt() async throws {
    setUp(.cards)
    let connect = try XCTUnwrap(card("4C55"))
    XCTAssertTrue(connect.card.needsTypedCode)
    XCTAssertEqual(model.approveBlocker(connect.id, readTicked: true, typedCode: "KQX"), .wrongCode)
    // A well-formed but wrong code reaches the Mac, which refuses it.
    try await model.approve(connect.id, readTicked: true, typedCode: "abcd efgh")
    world.relay.drain()
    XCTAssertEqual(card("4C55")?.state, .refused("wrong-code"))
    XCTAssertEqual(world.mac.events.last, .refused(requestId: connect.id, reason: "wrong-code"))
  }

  func testConnectWithTheRightCode() async throws {
    setUp(.cards)
    let connect = try XCTUnwrap(card("4C55"))
    try await model.approve(connect.id, readTicked: true, typedCode: "kqxm-rpdt")
    world.relay.drain()
    XCTAssertEqual(card("4C55")?.state, .approvedHere)
  }

  func testAnswerOnTheMacClosesTheCardHere() throws {
    setUp(.install)
    let entry = try XCTUnwrap(card("7B3F"))
    world.mac.answerAtMac(entry.id, approve: true)
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .answeredElsewhere(.approved))
    XCTAssertEqual(card("7B3F")?.answeredBy, world.mac.name)
  }

  func testNotConfirmedThenCheckAgainResendsTheSameSignature() async throws {
    setUp(.install)
    let entry = try XCTUnwrap(card("7B3F"))
    world.relay.tamperToMac = { _ in nil }
    try await model.approve(entry.id)
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .sending)
    time.advance(31)
    model.tick()
    XCTAssertEqual(card("7B3F")?.state, .notConfirmed)
    let first = card("7B3F")?.signedDecision
    world.relay.tamperToMac = nil
    try await model.approve(entry.id)
    XCTAssertEqual(keys.reasons.count, 1, "a resend doesn't sign again")
    world.relay.drain()
    XCTAssertEqual(card("7B3F")?.state, .approvedHere)
    XCTAssertEqual(card("7B3F")?.signedDecision, first)
  }

  func testExpiryRunsOnTheMonotonicClock() throws {
    setUp(.cards)
    // The wall clock jumping a day doesn't expire anything.
    time.now = time.now.addingTimeInterval(86_400 * 2)
    model.tick()
    XCTAssertEqual(card("8F20")?.state, .waiting)
    time.uptime += 121
    model.tick()
    XCTAssertEqual(card("8F20")?.state, .expired)
    XCTAssertEqual(card("7B3F")?.state, .waiting)
  }

  func testApproveWaitsAMomentAfterTheCardChanged() throws {
    setUp(.install, pair: false)
    world.pair(model)
    world.relay.drain()
    world.post()
    world.relay.drain()
    // Just arrived: too soon.
    XCTAssertEqual(model.approveBlocker(try XCTUnwrap(card("7B3F")).id, readTicked: false, typedCode: nil), .tooSoon)
    time.advance(1.5)
    XCTAssertNil(model.approveBlocker(try XCTUnwrap(card("7B3F")).id, readTicked: false, typedCode: nil))
    // Something elsewhere changing doesn't make the person wait again.
    world.mac.alert(kind: .notify, title: "Claude Code started a draft", body: "For yahoo.com")
    world.relay.drain()
    XCTAssertNil(model.approveBlocker(try XCTUnwrap(card("7B3F")).id, readTicked: false, typedCode: nil))
  }

  // MARK: J7

  func testLockDownDeclinesEverythingAndIsConfirmed() throws {
    setUp(.wrong)
    let session = try XCTUnwrap(card("6E11"))
    XCTAssertEqual(session.card.tone, .strong)
    XCTAssertTrue(session.card.becauseIsCaution, "a session not linked to anything is flagged")
    model.send(command: .lockdown)
    XCTAssertEqual(model.commands.first?.confirmed, false)
    world.relay.drain()
    XCTAssertEqual(model.commands.first?.confirmed, true)
    XCTAssertEqual(model.status?.safety, .lockdown)
    XCTAssertFalse(card("6E11")?.state.isOpen ?? true)
    XCTAssertTrue(keys.reasons.isEmpty, "lock down needs no Face ID")
  }

  func testRevokeAnAgentWithdrawsItsRequests() throws {
    setUp(.wrong)
    model.send(command: .revokeClient(FakeRequest.claudeCode))
    world.relay.drain()
    XCTAssertEqual(card("6E11")?.state, .withdrawn)
    XCTAssertFalse(model.status?.agents.contains { $0.clientId == FakeRequest.claudeCode } ?? true)
  }

  func testCantRevokeTheMacOrItself() {
    setUp(.quiet)
    model.send(command: .revokeDevice(world.mac.macId))
    model.send(command: .revokeDevice(keys.publicKeys.deviceId))
    XCTAssertTrue(model.commands.isEmpty)
  }

  func testLockAtTheRelay() {
    setUp(.quiet)
    model.lockAtRelay()
    world.relay.drain()
    XCTAssertTrue(world.relay.locked)
    XCTAssertTrue(model.relayLocked)
  }

  func testUnpairedByTheMacDeletesTheKeys() {
    setUp(.quiet)
    world.mac.revokePhone()
    world.relay.drain()
    guard case .unpaired(notice: .some) = model.phase else { return XCTFail("still \(model.phase)") }
    XCTAssertNil(store.state)
  }

  func testARelayRefusalAloneDoesntUnpair() {
    setUp(.quiet)
    world.relay.reachable = false
    model.disconnect()
    model.connect()
    world.relay.drain()
    XCTAssertEqual(model.phase, .paired)
    XCTAssertFalse(model.connected)
    XCTAssertNotNil(store.state)
  }

  // MARK: J8

  func testTheStoreIsPickedOnTheCardAndSigned() async throws {
    setUp(.admin)
    let store = try XCTUnwrap(card("3B77"))
    XCTAssertEqual(store.card.choices?.count, 4)
    XCTAssertEqual(store.card.tone, .neutral)
    XCTAssertEqual(model.approveBlocker(store.id, readTicked: false, typedCode: nil, choice: nil), .needsChoice)
    try await model.approve(store.id, choice: "2050")
    world.relay.drain()
    XCTAssertEqual(world.mac.events.last, .approved(requestId: store.id, deviceId: keys.publicKeys.deviceId, choice: "2050"))
  }

  func testRemoteToolCardUsesTheMacsNames() throws {
    setUp(.admin)
    let tool = try XCTUnwrap(card("9D02"))
    XCTAssertEqual(tool.card.title, "Turn on search_symbols for Claude app")
    XCTAssertTrue(tool.card.details.contains { $0.isClaim && $0.value == "Search symbols" }, "the adapter's title is a claim")
    XCTAssertEqual(tool.card.tone, .caution)
  }

  func testAsksTheMacToBuildACard() {
    setUp(.quiet)
    model.ask(PhoneAsk(action: "tool.remote-enable", adapterId: "yahoo-finance", tool: "search_symbols"))
    world.relay.drain()
    XCTAssertEqual(world.mac.events.last, .ask(PhoneAsk(action: "tool.remote-enable", adapterId: "yahoo-finance", tool: "search_symbols")))
  }

  func testLoginCodeForAHandoff() {
    setUp(.quiet)
    world.mac.handoff()
    world.relay.drain()
    XCTAssertEqual(model.handoffs.count, 1)
    XCTAssertTrue(model.sendLoginCode("handoff-woolworths-1", code: "482 913"))
    XCTAssertFalse(model.sendLoginCode("handoff-woolworths-1", code: "482913"), "one code per hand-off")
    world.relay.drain()
    XCTAssertEqual(world.mac.events.last, .loginCode(handoffId: "handoff-woolworths-1", code: "482913"))
    XCTAssertEqual(model.handoffs.first?.confirmed, true)
  }

  func testSignsInOnThePhoneAfterApprovingASiteSignIn() async throws {
    setUp(.quiet)
    world.mac.ask(.siteSignIn(id: "6E16xxxxxxxxxxxxxxxxxx"))
    world.relay.drain()
    time.advance(2)
    let entry = try XCTUnwrap(card("6E16"))
    XCTAssertEqual(entry.card.kind, .siteSignIn)
    XCTAssertTrue(entry.card.needsReadTick, "a strong card: the agent can do anything the person could")
    XCTAssertTrue(model.signIns.isEmpty, "nothing to sign in to before the approval")
    XCTAssertFalse(model.sendSiteSession(entry.id, cookies: [cookie("early")]))
    try await model.approve(entry.id, readTicked: true)
    XCTAssertTrue(model.signIns.isEmpty, "not until the Mac takes the approval")
    world.relay.drain()
    XCTAssertEqual(card("6E16")?.state, .approvedHere)
    let signIn = try XCTUnwrap(model.signIns.first)
    XCTAssertEqual(signIn.origin, "https://www.coles.com.au")
    XCTAssertTrue(model.signInOpen(signIn))
    XCTAssertFalse(model.sendSiteSession(entry.id, cookies: [cookie("bad name")]), "nothing the Mac would take")
    XCTAssertTrue(model.sendSiteSession(entry.id, cookies: [cookie("session", domain: ".coles.com.au"), cookie("bad name"), cookie("auth0", expires: nil)]))
    XCTAssertFalse(model.sendSiteSession(entry.id, cookies: [cookie("again")]), "one hand-over per sign-in")
    world.relay.drain()
    XCTAssertEqual(world.mac.events.last, .siteSession(requestId: entry.id, cookies: [cookie("session", domain: ".coles.com.au"), cookie("auth0", expires: nil)]))
    XCTAssertEqual(model.signIns.first?.confirmed, true)
  }

  func testASignInLapsesAfterHalfAnHour() async throws {
    setUp(.quiet)
    world.mac.ask(.siteSignIn(id: "6E17xxxxxxxxxxxxxxxxxx"))
    world.relay.drain()
    time.advance(2)
    let entry = try XCTUnwrap(card("6E17"))
    try await model.approve(entry.id, readTicked: true)
    world.relay.drain()
    time.advance(PhoneModel.signInWindow)
    XCTAssertFalse(model.signInOpen(try XCTUnwrap(model.signIns.first)))
    XCTAssertFalse(model.sendSiteSession(entry.id, cookies: [cookie("late")]))
    model.dismissSignIn(entry.id)
    XCTAssertTrue(model.signIns.isEmpty)
  }

  func testRoundTripsASiteSessionMessage() throws {
    let message = PhoneToMac.siteSession(seq: 3, requestId: "6E16xxxxxxxxxxxxxxxxxx", cookies: [cookie("a"), cookie("b", expires: nil)])
    XCTAssertEqual(try PhoneToMac.parse(message.text, macId: "mac"), message)
    XCTAssertTrue(message.text.contains("\"type\":\"site-session\""))
  }

  private func cookie(_ name: String, domain: String = "www.coles.com.au", expires: Int? = 1_900_000_000) -> SiteCookie {
    SiteCookie(name: name, value: "v-\(name.count)", domain: domain, path: "/", secure: true, httpOnly: true, sameSite: "lax", expires: expires)
  }

  // MARK: The channel

  func testHoldsAGapUntilTheMissingMessageArrives() {
    setUp(.quiet)
    let last = store.state!.lastInbound
    model.receive(message: .alert(seq: last + 2, kind: .notify, title: "Second", body: "B", at: Date()))
    XCTAssertTrue(model.missingMessages)
    XCTAssertTrue(model.alerts.isEmpty, "a message after a gap waits")
    model.receive(message: .alert(seq: last + 1, kind: .notify, title: "First", body: "A", at: Date()))
    XCTAssertFalse(model.missingMessages)
    XCTAssertEqual(model.alerts.map(\.title), ["Second", "First"])
    // A replay of either does nothing.
    model.receive(message: .alert(seq: last + 1, kind: .notify, title: "First", body: "A", at: Date()))
    XCTAssertEqual(model.alerts.count, 2)
  }

  func testDropsTamperedEnvelopes() {
    setUp(.quiet)
    world.relay.tamperToPhone = { text in
      // Flip one character inside the ciphertext.
      guard text.contains("\"envelope\""), let ct = text.range(of: "\"ct\":\"") else { return text }
      var chars = Array(text)
      let i = text.distance(from: text.startIndex, to: ct.upperBound) + 5
      chars[i] = chars[i] == "A" ? "B" : "A"
      return String(chars)
    }
    let before = model.dropped
    for i in 0..<10 { world.mac.alert(kind: .notify, title: "T\(i)", body: "B") }
    world.relay.drain()
    world.relay.tamperToPhone = nil
    XCTAssertEqual(model.dropped, before + 10)
    XCTAssertTrue(model.alerts.isEmpty)
  }

  func testRefusesASecondTextForTheSameRequest() {
    setUp(.install)
    let unreadable = model.unreadable
    world.mac.ask(.install(id: "7B3Fxxxxxxxxxxxxxxxxxx", note: "A different note"))
    world.relay.drain()
    XCTAssertEqual(model.unreadable, unreadable + 1)
    XCTAssertEqual(model.cards.filter { $0.id.hasPrefix("7B3F") }.count, 1)
  }

  func testSurvivesARestart() {
    setUp(.cards)
    let ids = Set(model.cards.map(\.id))
    let keys = self.keys!
    let again = PhoneModel(transport: world.relay, store: store, clock: time.clock, keys: PhoneModel.Keys(make: { keys }, load: { _ in keys }))
    XCTAssertEqual(again.phase, .paired)
    XCTAssertEqual(Set(again.cards.map(\.id)), ids)
  }

  // MARK: Red team regressions

  func testAChallengeWithANonceTheMacDidntSignIsRefused() {
    setUp(.quiet, pair: false)
    world.mac.autoConfirmPairing = false
    world.relay.tamperToPhone = { text in
      guard text.contains("pairing-challenge"), let r = text.range(of: "\"macNonce\":\"") else { return text }
      // A relay holding the QR's secret swaps in a nonce it ground for its own reply.
      var chars = Array(text)
      let i = text.distance(from: text.startIndex, to: r.upperBound) + 3
      chars[i] = chars[i] == "A" ? "B" : "A"
      return String(chars)
    }
    world.pair(model)
    world.relay.drain()
    XCTAssertEqual(model.phase, .pairing(.failed(.abandoned)))
  }

  func testAnUnsignedChallengeIsRefused() {
    setUp(.quiet, pair: false)
    world.mac.autoConfirmPairing = false
    world.relay.tamperToPhone = { text in
      guard text.contains("pairing-challenge"), let r = text.range(of: ",\"signature\":\"") else { return text }
      return String(text[..<r.lowerBound]) + "}"
    }
    world.pair(model)
    world.relay.drain()
    XCTAssertEqual(model.phase, .pairing(.sending), "an unsigned challenge is not a challenge")
  }

  func testAMessageAfterAGapIsNotAcked() {
    setUp(.quiet)
    let acked = world.mac.ackedCount
    let last = store.state!.lastInbound
    model.receive(message: .alert(seq: last + 2, kind: .notify, title: "Second", body: "B", at: Date()))
    world.relay.drain()
    XCTAssertEqual(world.mac.ackedCount, acked, "the Mac must keep it until it is accepted in order")
  }

  func testAnExpiredCardDoesNotComeBackAfterARestart() {
    setUp(.install)
    time.advance(25 * 3600)
    model.tick()
    XCTAssertEqual(card("7B3F")?.state, .expired)
    let keys = self.keys!
    let again = PhoneModel(transport: world.relay, store: store, clock: time.clock, keys: PhoneModel.Keys(make: { keys }, load: { _ in keys }))
    XCTAssertFalse(again.openCards.contains { $0.id.hasPrefix("7B3F") })
  }

  func testASavedRequestItCantUseIsDroppedQuietlyOnLaunch() {
    setUp(.install)
    let good = store.state!.requests
    XCTAssertFalse(good.isEmpty)
    let foreign = good[0].replacingOccurrences(of: world.mac.macId, with: String(repeating: "0", count: world.mac.macId.count))
    store.state!.requests = good + ["{not json", foreign]
    let keys = self.keys!
    let again = PhoneModel(transport: world.relay, store: store, clock: time.clock, keys: PhoneModel.Keys(make: { keys }, load: { _ in keys }))
    XCTAssertEqual(again.unreadable, 0, "no \"couldn't read\" for requests saved by an earlier launch")
    XCTAssertEqual(store.state!.requests, good)
    XCTAssertTrue(again.cards.contains { $0.id.hasPrefix("7B3F") })
  }

  func testAnExpiredSavedRequestIsForgottenOnLaunch() {
    setUp(.install)
    XCTAssertFalse(store.state!.requests.isEmpty)
    time.advance(25 * 3600)
    let keys = self.keys!
    let again = PhoneModel(transport: world.relay, store: store, clock: time.clock, keys: PhoneModel.Keys(make: { keys }, load: { _ in keys }))
    XCTAssertEqual(again.unreadable, 0)
    XCTAssertTrue(store.state!.requests.isEmpty)
    XCTAssertFalse(again.openCards.contains { $0.id.hasPrefix("7B3F") })
  }

  func testAKeyThatCantBeReadKeepsThePairing() {
    setUp(.quiet)
    struct Locked: Error {}
    let again = PhoneModel(
      transport: world.relay, store: store, clock: time.clock, keys: PhoneModel.Keys(make: { throw Locked() }, load: { _ in throw Locked() })
    )
    guard case .unpaired(notice: .some) = again.phase else { return XCTFail("expected a notice") }
    XCTAssertNotNil(store.state, "the pairing is kept for the next launch")
  }

  func testAgentTextIsIsolatedInRows() throws {
    setUp(.admin)
    let store = try XCTUnwrap(card("3B77"))
    XCTAssertTrue(store.card.rows.allSatisfy { !$0.isClaim || $0.text.contains("\u{2068}") })
  }
}
