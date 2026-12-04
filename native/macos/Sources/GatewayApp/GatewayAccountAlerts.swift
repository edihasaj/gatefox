import AppKit
import Foundation
import UserNotifications

/// A lost account sign-in, as the gateway service reports it through `gatefox://account-alert`.
struct GatewayAccountAlert: Equatable, Sendable {
    let providerID: String
    let label: String

    static let category = "gatefox.account-sign-in"
    static let signInAction = "gatefox.sign-in"

    /// Accepts only the service's own URL shape; anything else is ignored.
    init?(url: URL) {
        guard url.scheme == "gatefox", url.host == "account-alert",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let provider = items.first(where: { $0.name == "provider" })?.value,
              provider.range(of: #"^[A-Za-z0-9._-]{1,128}$"#, options: .regularExpression) != nil else { return nil }
        let label = items.first(where: { $0.name == "label" })?.value ?? provider
        self.init(providerID: provider, label: String(label.prefix(80)))
    }

    init(providerID: String, label: String) {
        self.providerID = providerID
        self.label = label
    }

    init?(userInfo: [AnyHashable: Any]) {
        guard let provider = userInfo["provider"] as? String else { return nil }
        self.init(providerID: provider, label: userInfo["label"] as? String ?? provider)
    }

    var title: String { "\(label) needs you to sign in again" }
    var body: String { "GateFox could not keep this account signed in. Click to sign in; the new login is saved automatically." }
}

/// Posts the alert and turns a click into that account's sign-in.
@MainActor
final class GatewayAccountAlerts: NSObject, UNUserNotificationCenterDelegate {
    weak var navigation: GatewayNavigation?
    weak var connections: GatewayConnectionsModel?
    private var pending: GatewayAccountAlert?

    func start() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let action = UNNotificationAction(identifier: GatewayAccountAlert.signInAction, title: "Sign In", options: [.foreground])
        center.setNotificationCategories([UNNotificationCategory(identifier: GatewayAccountAlert.category, actions: [action], intentIdentifiers: [])])
    }

    func post(_ alert: GatewayAccountAlert) {
        let center = UNUserNotificationCenter.current()
        Task {
            guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
            let content = UNMutableNotificationContent()
            content.title = alert.title
            content.body = alert.body
            content.sound = .default
            content.categoryIdentifier = GatewayAccountAlert.category
            content.userInfo = ["provider": alert.providerID, "label": alert.label]
            // One notification per account: a repeat replaces the earlier one.
            try? await center.add(UNNotificationRequest(identifier: "account-sign-in.\(alert.providerID)", content: content, trigger: nil))
        }
    }

    /// The window may not exist yet on a cold launch, so the sign-in waits for the models.
    func signIn(_ alert: GatewayAccountAlert) {
        pending = alert
        flush()
    }

    func flush() {
        guard let alert = pending, let navigation, let connections else { return }
        pending = nil
        NSApp.activate()
        navigation.selection = .connections
        Task { await connections.authenticate(providerID: alert.providerID) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier || response.actionIdentifier == GatewayAccountAlert.signInAction,
              let alert = GatewayAccountAlert(userInfo: response.notification.request.content.userInfo) else { return }
        await MainActor.run { signIn(alert) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}
