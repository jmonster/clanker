import Foundation

/// An email address or phone number, without the punctuation people write it with.
struct MessageAddress {
  let value: String
  var isPhone: Bool { !value.contains("@") }

  /// What any two spellings of one address share, to look it up by.
  var key: String { isPhone ? String(value.suffix(7)) : value }

  init?(_ raw: String) {
    // Contacts can wrap a copied number in marks for its direction.
    let text = String(raw.unicodeScalars.filter { !$0.properties.isBidiControl })
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if text.wholeMatch(of: #/[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+/#) != nil {
      value = text
    } else if text.wholeMatch(of: #/\+?[0-9\s()/.\-\u{2010}-\u{2015}]+/#) != nil {
      // A number with its country code leaves out the zero that some write as (0).
      let full = text.hasPrefix("+")
      let digits = (full ? text.replacing("(0)", with: "") : text).filter(\.isNumber)
      guard (3...15).contains(digits.count) else { return nil }
      value = (full ? "+" : "") + digits
    } else {
      return nil
    }
  }

  /// A number saved without its country code is the end of the one that Messages has.
  func matches(_ other: MessageAddress) -> Bool {
    guard isPhone, other.isPhone, value.hasPrefix("+") != other.value.hasPrefix("+") else {
      return value == other.value
    }
    let (full, local) = value.hasPrefix("+") ? (value, other.value) : (other.value, value)
    let number = local.drop { $0 == "0" }
    return number.count >= 7 && full.hasSuffix(number) && full.count - number.count <= 4
  }
}
