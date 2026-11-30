import AppKit
import SwiftUI

enum AccentPalette: String, CaseIterable, Identifiable {
  case jade
  case indigo
  case mono

  var id: String { rawValue }

  var title: String {
    switch self {
    case .jade: return "翠绿"
    case .indigo: return "靛蓝"
    case .mono: return "黑白"
    }
  }
}

enum AppearanceMode: String, CaseIterable, Identifiable {
  case system
  case light
  case dark

  var id: String { rawValue }

  var title: String {
    switch self {
    case .system: return "跟随系统"
    case .light: return "浅色"
    case .dark: return "深色"
    }
  }

  var nsAppearance: NSAppearance? {
    switch self {
    case .system: return nil
    case .light: return NSAppearance(named: .aqua)
    case .dark: return NSAppearance(named: .darkAqua)
    }
  }
}

enum MenuBarDisplayMode: String, CaseIterable, Identifiable {
  case icon
  case percent
  case usd
  case bars

  var id: String { rawValue }

  var title: String {
    switch self {
    case .icon: return "纯图标"
    case .percent: return "最高比例"
    case .usd: return "今日估值"
    case .bars: return "双微条"
    }
  }
}

struct MeterleafColors {
  let scheme: ColorScheme
  let palette: AccentPalette

  private var isDark: Bool { scheme == .dark }

  var canvas: Color { isDark ? Color(hex: 0x0F0F11) : Color(hex: 0xF7F7F8) }
  var sidebar: Color { isDark ? Color(hex: 0x121215) : Color(hex: 0xFBFBFC) }
  var surface: Color { isDark ? Color(hex: 0x161619) : Color(hex: 0xFFFFFF) }
  var cardSurface: Color {
    isDark
      ? Color(hex: 0x18181C).opacity(0.94)
      : Color(hex: 0xFFFFFF).opacity(0.94)
  }
  var soft: Color { isDark ? Color(hex: 0x1F1F24) : Color(hex: 0xF1F2F4) }
  var elevated: Color { isDark ? Color(hex: 0x2B2B33) : Color(hex: 0xFFFFFF) }
  var line: Color { isDark ? Color(hex: 0x27272D) : Color(hex: 0xE4E5E9) }
  var lineSoft: Color { isDark ? Color(hex: 0x1F1F24) : Color(hex: 0xEFF0F3) }
  var controlLine: Color { isDark ? Color(hex: 0x383842) : Color(hex: 0xD4D6DC) }
  var track: Color { isDark ? Color(hex: 0x26262C) : Color(hex: 0xE8E9ED) }
  var ink: Color { isDark ? Color(hex: 0xF2F2F3) : Color(hex: 0x18181B) }
  var muted: Color { isDark ? Color(hex: 0xA0A1AB) : Color(hex: 0x5B5C66) }
  var faint: Color { isDark ? Color(hex: 0x868893) : Color(hex: 0x6B6D78) }
  var warn: Color { isDark ? Color(hex: 0xF59E0B) : Color(hex: 0xD97706) }
  var forecastUrgent: Color { isDark ? Color(hex: 0xF59E0B) : Color(hex: 0xB45309) }
  var danger: Color { isDark ? Color(hex: 0xF2798A) : Color(hex: 0xC8323F) }
  var quotaAlert: Color { isDark ? Color(hex: 0xEF4444) : Color(hex: 0xDC2626) }

  var accent: Color {
    switch (palette, isDark) {
    case (.jade, false): return Color(hex: 0x0B7A4A)
    case (.jade, true): return Color(hex: 0x3CCB8A)
    case (.indigo, false): return Color(hex: 0x4F46E5)
    case (.indigo, true): return Color(hex: 0x8B8CF6)
    case (.mono, false): return Color(hex: 0x18181B)
    case (.mono, true): return Color(hex: 0xF2F2F3)
    }
  }

  var accentInk: Color {
    switch (palette, isDark) {
    case (.jade, false): return .white
    case (.jade, true): return Color(hex: 0x07130D)
    case (.indigo, false): return .white
    case (.indigo, true): return Color(hex: 0x0D0D22)
    case (.mono, false): return .white
    case (.mono, true): return Color(hex: 0x111113)
    }
  }

  // 与 src/web/styles.css 保持一致（浅色 8% / 28%，深色 12% / 34%）
  var accentSoft: Color {
    accent.opacity(isDark ? 0.12 : 0.08)
  }

  var accentLine: Color {
    accent.opacity(isDark ? 0.34 : 0.28)
  }

  var glassBorder: Color {
    isDark ? Color.white.opacity(0.11) : Color(hex: 0x0F172A).opacity(0.11)
  }

  var glassShell: Color {
    isDark
      ? Color(hex: 0x18181C).opacity(0.86)
      : Color(hex: 0xF8F9FB).opacity(0.84)
  }

  var glassControl: Color {
    isDark ? Color.white.opacity(0.08) : Color.white.opacity(0.64)
  }

  /// 三段连续额度色曲线（在 OKLCH 空间插值，对齐 src/web/styles.css 的 color-mix(in oklch, ...)）：
  /// 0..30% 强调色，30..65% 渐变为琥珀警告色，65..100% 渐变为告警红。
  func quotaFillColor(percent: Double) -> Color {
    let clamped = min(max(percent, 0), 100)
    let startRGB = rgbComponents(for: accent)
    let warnRGB = rgbComponents(for: warn)
    let alertRGB = rgbComponents(for: quotaAlert)
    if clamped <= 30 {
      return accent
    } else if clamped <= 65 {
      let t = (clamped - 30) / 35.0
      return Color.mixOKLCH(startRGB, warnRGB, t: t)
    } else {
      let t = (clamped - 65) / 35.0
      return Color.mixOKLCH(warnRGB, alertRGB, t: t)
    }
  }

  private func rgbComponents(for color: Color) -> (Double, Double, Double) {
    let ns = NSColor(color).usingColorSpace(.sRGB) ?? NSColor.systemGreen
    return (Double(ns.redComponent), Double(ns.greenComponent), Double(ns.blueComponent))
  }
}

extension Color {
  init(hex: UInt32, alpha: Double = 1.0) {
    let r = Double((hex >> 16) & 0xFF) / 255.0
    let g = Double((hex >> 8) & 0xFF) / 255.0
    let b = Double(hex & 0xFF) / 255.0
    self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
  }

  /// CSS `color-mix(in oklch, a, b t)` 的精确数值实现，避免 sRGB 中段发灰发暗。
  static func mixOKLCH(_ a: (Double, Double, Double), _ b: (Double, Double, Double), t: Double) -> Color {
    let u = min(max(t, 0), 1)
    let lchA = srgbToOKLCH(a)
    let lchB = srgbToOKLCH(b)

    let l = lchA.0 + (lchB.0 - lchA.0) * u
    let c = lchA.1 + (lchB.1 - lchA.1) * u

    let h: Double
    if lchA.1 < 1e-4 {
      h = lchB.2
    } else if lchB.1 < 1e-4 {
      h = lchA.2
    } else {
      var dh = lchB.2 - lchA.2
      if dh > .pi { dh -= 2 * .pi }
      else if dh < -.pi { dh += 2 * .pi }
      h = lchA.2 + dh * u
    }

    let out = oklchToSRGB((l, c, h))
    return Color(.sRGB, red: out.0, green: out.1, blue: out.2, opacity: 1)
  }

  private static func srgbToLinear(_ c: Double) -> Double {
    c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4)
  }

  private static func linearToSRGB(_ c: Double) -> Double {
    let v = min(max(c, 0), 1)
    return v <= 0.0031308 ? (12.92 * v) : (1.055 * pow(v, 1.0 / 2.4) - 0.055)
  }

  private static func srgbToOKLCH(_ rgb: (Double, Double, Double)) -> (Double, Double, Double) {
    let r = srgbToLinear(rgb.0)
    let g = srgbToLinear(rgb.1)
    let b = srgbToLinear(rgb.2)

    let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

    let L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
    let a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
    let bLab = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s

    let C = hypot(a, bLab)
    let H = atan2(bLab, a)
    return (L, C, H)
  }

  private static func oklchToSRGB(_ lch: (Double, Double, Double)) -> (Double, Double, Double) {
    let a = lch.1 * cos(lch.2)
    let b = lch.1 * sin(lch.2)

    let l_ = lch.0 + 0.3963377774 * a + 0.2158037573 * b
    let m_ = lch.0 - 0.1055613458 * a - 0.0638541728 * b
    let s_ = lch.0 - 0.0894841775 * a - 1.2914855480 * b

    let l = l_ * l_ * l_
    let m = m_ * m_ * m_
    let s = s_ * s_ * s_

    let r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    let bOut = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return (linearToSRGB(r), linearToSRGB(g), linearToSRGB(bOut))
  }
}

// MARK: - Shared Reusable Native Badges & Chips

struct PlanChip: View {
  let label: String
  let tier: Int?
  let colors: MeterleafColors

  var body: some View {
    Text(label)
      .font(.system(size: 11, weight: .semibold))
      .lineLimit(1)
      .padding(.horizontal, 6.5)
      .frame(height: 19)
      .foregroundStyle(foreground)
      .background(background)
      .overlay(
        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
          .stroke(border, lineWidth: 0.75)
      )
      .clipShape(RoundedRectangle(cornerRadius: 5.5, style: .continuous))
  }

  private var foreground: Color {
    switch tier {
    case 3: return colors.accentInk
    case 2: return colors.accent
    default: return colors.muted
    }
  }

  private var background: Color {
    switch tier {
    case 3: return colors.accent
    case 2: return colors.accentSoft
    default: return Color.clear
    }
  }

  private var border: Color {
    switch tier {
    case 3: return colors.accent
    case 2: return colors.accentLine
    default: return colors.line
    }
  }
}

enum StatusPillTone {
  case ok, muted, warn, error
}

struct StatusPill: View {
  let text: String
  let tone: StatusPillTone
  let colors: MeterleafColors

  var body: some View {
    Text(text)
      .font(.system(size: 11.5, weight: .medium))
      .lineLimit(1)
      .padding(.horizontal, 8)
      .frame(height: 22)
      .foregroundStyle(foreground)
      .background(background)
      .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
  }

  private var foreground: Color {
    switch tone {
    case .ok: return colors.accent
    case .muted: return colors.muted
    case .warn: return colors.forecastUrgent
    case .error: return colors.danger
    }
  }

  private var background: Color {
    switch tone {
    case .ok: return colors.accentSoft
    case .muted: return colors.soft
    case .warn: return colors.warn.opacity(0.14)
    case .error: return colors.danger.opacity(0.14)
    }
  }
}

struct InlineBanner: View {
  let text: String
  let tone: StatusPillTone
  let colors: MeterleafColors
  var actionTitle: String? = nil
  var action: (() -> Void)? = nil

  var body: some View {
    HStack(spacing: 12) {
      Text(text)
        .font(.system(size: 12))
        .foregroundStyle(tone == .error ? colors.danger : colors.ink)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 8)
      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .buttonStyle(.bordered)
          .controlSize(.small)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(background)
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(border, lineWidth: 0.75)
    )
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  private var background: Color {
    switch tone {
    case .ok: return colors.accentSoft
    case .muted: return colors.soft
    case .warn: return colors.warn.opacity(0.12)
    case .error: return colors.danger.opacity(0.10)
    }
  }

  private var border: Color {
    switch tone {
    case .ok: return colors.accentLine
    case .muted: return colors.line
    case .warn: return colors.warn.opacity(0.34)
    case .error: return colors.danger.opacity(0.32)
    }
  }
}

/// 与 DESIGN.md 对齐的主操作按钮，深色翠绿与黑白模式下自动使用高对比 accentInk 文本。
struct AccentPrimaryButtonStyle: ButtonStyle {
  let colors: MeterleafColors

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 12, weight: .semibold))
      .foregroundStyle(colors.accentInk)
      .padding(.horizontal, 10)
      .frame(height: 26)
      .background(colors.accent.opacity(configuration.isPressed ? 0.85 : 1.0))
      .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
  }
}

/// 替代系统蓝色 segmented 控件的中性胶囊切换器，保持浅深色与三套配色视觉统一。
struct SegmentedPillPicker<Option: Hashable & Identifiable>: View {
  let options: [Option]
  @Binding var selection: Option
  let label: (Option) -> String
  let colors: MeterleafColors

  var body: some View {
    HStack(spacing: 2) {
      ForEach(options) { option in
        let active = selection == option
        Button {
          selection = option
        } label: {
          Text(label(option))
            .font(.system(size: 12, weight: active ? .semibold : .medium))
            .foregroundStyle(active ? colors.ink : colors.muted)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(active ? colors.elevated : Color.clear)
            .overlay(
              RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(active ? colors.line : Color.clear, lineWidth: 0.5)
            )
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
      }
    }
    .padding(2)
    .background(colors.soft)
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(colors.line, lineWidth: 0.5)
    )
    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    .fixedSize(horizontal: true, vertical: false)
  }
}
