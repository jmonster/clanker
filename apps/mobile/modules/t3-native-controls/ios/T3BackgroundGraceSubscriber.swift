import ExpoModulesCore
import UIKit

public final class T3BackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private static var task = UIBackgroundTaskIdentifier.invalid
  private static var busy = false

  static func setBusy(_ value: Bool) {
    busy = value
    if !value {
      endTask()
    } else if UIApplication.shared.applicationState == .background {
      beginTask()
    }
  }

  public func applicationDidEnterBackground(_ application: UIApplication) {
    Self.beginTask()
  }

  public func applicationWillEnterForeground(_ application: UIApplication) {
    Self.endTask()
  }

  private static func beginTask() {
    guard busy, task == .invalid else { return }
    task = UIApplication.shared.beginBackgroundTask(withName: "T3 pending work") {
      endTask()
    }
  }

  private static func endTask() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
