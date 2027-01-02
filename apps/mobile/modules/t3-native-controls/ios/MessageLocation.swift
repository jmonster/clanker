import CoreLocation
import Foundation

// Shared by the Mac helper and iOS. A tap produces a draft link, never a live feed.
@MainActor
final class MessageLocation: NSObject, CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private var completion: CheckedContinuation<String?, Never>?

  func link() async -> String? {
    await withCheckedContinuation { result in
      completion = result
      manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
      manager.delegate = self
    }
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard completion != nil else { return }
    switch manager.authorizationStatus {
    case .notDetermined: manager.requestWhenInUseAuthorization()
    case .denied, .restricted: finish(nil)
    default: manager.requestLocation()
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let point = locations.last, point.horizontalAccuracy >= 0,
      abs(point.timestamp.timeIntervalSinceNow) < 60 else { finish(nil); return }
    let coordinate = point.coordinate
    finish("https://maps.apple.com/?ll=\(coordinate.latitude),\(coordinate.longitude)&q=📍")
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) { finish(nil) }

  private func finish(_ link: String?) {
    manager.delegate = nil
    completion?.resume(returning: link)
    completion = nil
  }
}
