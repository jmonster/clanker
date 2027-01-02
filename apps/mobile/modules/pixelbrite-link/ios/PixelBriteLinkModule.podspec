Pod::Spec.new do |s|
  s.name = 'PixelBriteLinkModule'
  s.version = '1.0.0'
  s.summary = 'Loopback ports on the phone that reach the user\'s computers.'
  s.author = 'Wabi Sabi Ware'
  s.homepage = 'https://pixelbrite.site'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  # Built by `scripts/apple` in the pixelbrite-link repository.
  s.vendored_frameworks = 'PixelBriteLink.xcframework'
end
