<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/clanker/Clanker.icon/Assets/robot-dark.svg">
  <img alt="Clanker’s robot" src="assets/clanker/Clanker.icon/Assets/robot.svg" width="96">
</picture>

# Clanker

Clanker runs coding agents such as Claude Code and Codex on your Mac and
lets you steer them from your iPhone. It’s a fork of
[T3 Code](https://github.com/pingdotgg/t3code) that connects the two
directly, with end-to-end encryption and without an account.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/hero.webp">
  <img alt="Clanker in the Pixel Brite theme. On the Mac, an agent implements offline editing. On the iPhone, another reports duplicate photos found during import." src=".github/readme/hero-light.webp">
</picture>

## What Clanker adds to T3 Code

- **A direct, private connection.** Your iPhone and Mac reach each other
  over [Pixel Brite Link](https://github.com/jmonster/pixelbrite/tree/main/link),
  at home or away, and only they can read what they send. T3 Connect needs
  an account and sends your traffic through Cloudflare, which decrypts it
  on the way.
- **Devices that pair themselves.** The Macs and iPhones on your Apple
  Account find each other through iCloud Keychain and stay paired until
  you remove them.
- **The same settings everywhere.** Your agents, API keys, keyboard
  shortcuts and themes sync between your devices through iCloud Keychain,
  where only they can read them.
- **Alerts from your own Mac.** Each Mac sends its notifications and its
  own Live Activity straight to Apple’s push service. T3 Code sends your
  project and thread titles through its own server first.
- **Live dictation.** Your words appear as you speak, and you can edit
  them mid-sentence. You [choose](docs/user/voice-input.md) whether
  your iPhone or your Mac transcribes your speech.
- **Tap to dictate.** Turn this on in **Settings → Voice** on your iPhone
  or iPad. A tap in the message field starts dictation without opening
  the keyboard. Tap the keyboard icon to type, or touch and hold the
  field to select the whole draft.
- **Context and limits at a glance.** Rings in the message box show how
  full the chat’s context window is and how much of your provider’s limit
  is left. On the iPhone the Usage tab’s icon shows the same for every
  provider.
- **Nothing reported to T3.** T3 Code reports the models you use, your
  token counts and app crashes to its makers unless you turn that off.
  Clanker sends them nothing.
- **Two themes.** Pixel Brite is black felt with neon pink, or cream paper
  in light mode. Twilight Zone is 1950s science fiction in black, white
  and gray.

[Remote access](docs/user/remote-access.md#pixel-brite-link) · [Voice input](docs/user/voice-input.md) · [Provider setup](docs/user/install.md#providers) · [Permissions](docs/user/permission-modes.md) · [Source control](docs/user/source-control.md)

<details>
<summary><strong>Build for Mac and iPhone</strong></summary>

Use an Apple silicon Mac with Xcode, XcodeGen, CocoaPods, Rust, Node.js 26
and pnpm 12. Sign in to Xcode with an Apple Developer Program account.
The Mac helper needs a Developer ID Application certificate.

Clone the two repositories side by side. The build scripts compile Link
from the `link` directory of the Pixel Brite checkout.

```sh
git clone https://github.com/jmonster/clanker.git
git clone https://github.com/jmonster/pixelbrite.git
cd clanker
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
```

Create a local `.env` file at the root of the Clanker checkout. Supply
your team ID, a bundle ID you control and the identifier of your iPhone
from Xcode’s Devices and Simulators window.

```dotenv
CLANKER_TEAM=ABCDE12345
CLANKER_ID=com.example.clanker
CLANKER_DEVICE=your-device-identifier
```

Connect the phone to your Mac, then run:

```sh
scripts/mac
scripts/duo --provision
```

The Mac app installs in `/Applications` and keeps its data in `~/.clanker`.
On first launch you can import an existing T3 Code profile. Quit T3 Code
before opening an imported profile because both copies share an identity.

In **Settings → Sharing & access**, enable **Allow Pixel Brite Link**.
For manual pairing, choose **Add device** on the Mac and scan the code
under **Settings → Environments → Add environment** on the phone.
See [remote access](docs/user/remote-access.md#pixel-brite-link) for relay
settings and device removal.

### Connect a coding agent

Install and sign in to a provider on the Mac that runs your projects.
For example, run `codex login` for Codex or `claude auth login` for
Claude Code. The iPhone uses the agent on that Mac.

### Optional push alerts

Create a sandbox APNs signing key in your Apple developer account.
Import it on one Mac and enable **Device Notifications** on the phone.

```sh
scripts/mac --push-key KEY_ID < AuthKey_KEY_ID.p8
```

The helper stores the key in iCloud Keychain. Keep the original file
outside the checkout.

</details>

[All docs](docs/README.md)

Clanker’s own code is under the [Pixel Brite Source License](LICENSE).
T3 Code’s is under the MIT License.
