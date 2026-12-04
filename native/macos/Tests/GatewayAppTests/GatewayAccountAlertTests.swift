import Foundation
import XCTest
@testable import GatewayApp

final class GatewayAccountAlertTests: XCTestCase {
    func testServiceURLBecomesAnAlert() throws {
        let url = try XCTUnwrap(URL(string: "gatefox://account-alert?provider=claude-secondary&label=Claude%202&reason=session_expired"))
        let alert = try XCTUnwrap(GatewayAccountAlert(url: url))
        XCTAssertEqual(alert.providerID, "claude-secondary")
        XCTAssertEqual(alert.label, "Claude 2")
        XCTAssertEqual(alert.title, "Claude 2 needs you to sign in again")
    }

    func testForeignOrMalformedURLsAreIgnored() throws {
        for text in [
            "https://account-alert?provider=claude",
            "gatefox://other?provider=claude",
            "gatefox://account-alert",
            "gatefox://account-alert?provider=../../etc",
            "gatefox://account-alert?provider=a%20b",
        ] {
            XCTAssertNil(GatewayAccountAlert(url: try XCTUnwrap(URL(string: text))), text)
        }
    }

    func testNotificationPayloadRoundTrips() throws {
        let alert = GatewayAccountAlert(providerID: "codex-primary", label: "Codex")
        let restored = try XCTUnwrap(GatewayAccountAlert(userInfo: ["provider": alert.providerID, "label": alert.label]))
        XCTAssertEqual(restored, alert)
        XCTAssertNil(GatewayAccountAlert(userInfo: [:]))
    }
}
