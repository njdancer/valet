import SwiftUI
import ValetPhoneCore
import ValetProtocol
import WebKit

/// An approved sign-in waiting for the person: they sign in to the site on this phone, and the web
/// view's cookies go to the Mac for one agent's session (docs/agent-browser.md#phone-sign-in).
struct SignInRow: View {
  let model: PhoneModel
  let entry: SignInEntry
  @State private var open = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(verbatim: "Sign in to \(host)").font(.headline)
      if entry.sentSeq != nil {
        Text(entry.confirmed ? "Sent to your Mac. The agent can use the site now." : "Sending to your Mac\u{2026}")
          .foregroundStyle(Color.secondary)
          .accessibilityIdentifier("signin.sent")
      } else if !model.signInOpen(entry) {
        Text("Too late: ask the agent to ask again.").foregroundStyle(Color.secondary)
      } else {
        Text("Sign in on this phone. Use your password manager as usual: the agent gets the signed-in session, never your password.")
          .font(.subheadline)
        HStack {
          Button("Sign in") { open = true }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("signin.open")
          Button("Not now") { model.dismissSignIn(entry.id) }
            .accessibilityIdentifier("signin.dismiss")
        }
      }
    }
    .sheet(isPresented: $open) {
      SiteSignInSheet(model: model, entry: entry) { open = false }
    }
  }

  private var host: String { URL(string: entry.origin)?.host ?? entry.origin }
}

struct SiteSignInSheet: View {
  let model: PhoneModel
  let entry: SignInEntry
  let close: () -> Void
  /// A store of its own that is never saved: each sign-in starts signed out and leaves nothing behind.
  @State private var store = WKWebsiteDataStore.nonPersistent()
  @State private var sending = false
  @State private var problem: String?

  var body: some View {
    NavigationStack {
      SignInWebView(url: URL(string: entry.origin), store: store)
        .ignoresSafeArea(edges: .bottom)
        .navigationTitle(URL(string: entry.origin)?.host ?? "Sign in")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Cancel", action: close).accessibilityIdentifier("signin.cancel")
          }
          ToolbarItem(placement: .confirmationAction) {
            Button("I\u{2019}m signed in") { Task { await finish() } }
              .disabled(sending)
              .accessibilityIdentifier("signin.done")
          }
        }
        .safeAreaInset(edge: .top) {
          if let problem {
            Text(verbatim: problem).font(.footnote).foregroundStyle(Palette.strong).padding(8)
          }
        }
    }
  }

  private func finish() async {
    sending = true
    defer { sending = false }
    let cookies = await store.httpCookieStore.allCookies()
    let mapped = cookies.map(SiteCookie.init(cookie:))
    if model.sendSiteSession(entry.id, cookies: mapped) {
      close()
    } else {
      problem = "Nothing to send yet. Finish signing in first."
    }
  }
}

extension SiteCookie {
  init(cookie: HTTPCookie) {
    let sameSite: String
    switch cookie.sameSitePolicy {
    case .some(.sameSiteLax): sameSite = "lax"
    case .some(.sameSiteStrict): sameSite = "strict"
    default:
      // HTTPCookie has no constant for None; the attribute still comes through as text.
      let raw = (cookie.properties?[HTTPCookiePropertyKey("SameSite")] as? String)?.lowercased()
      sameSite = raw == "none" ? "none" : "unspecified"
    }
    self.init(
      name: cookie.name, value: cookie.value, domain: cookie.domain.lowercased(), path: cookie.path.isEmpty ? "/" : cookie.path,
      secure: cookie.isSecure, httpOnly: cookie.isHTTPOnly, sameSite: sameSite,
      expires: cookie.isSessionOnly ? nil : cookie.expiresDate.map { Int($0.timeIntervalSince1970) }
    )
  }
}

private struct SignInWebView: UIViewRepresentable {
  let url: URL?
  let store: WKWebsiteDataStore

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = store
    // The desktop site, as the Mac's browser will ask for it with these cookies.
    config.defaultWebpagePreferences.preferredContentMode = .desktop
    let view = WKWebView(frame: .zero, configuration: config)
    view.allowsBackForwardNavigationGestures = true
    view.accessibilityIdentifier = "signin.web"
    if let url, url.scheme == "https" { view.load(URLRequest(url: url)) }
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {}
}
