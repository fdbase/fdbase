import Foundation
import os

/// Calm, human-readable formatters following HCI v2.0 & Tone UI v1.3 (`P0-07`):
/// zero raw machine dot-codes, zero 3-segment `·` machine chains, and zero per-call ICU allocations.
public enum HumanFormat: Sendable {
    private struct FormatterKey: Hashable, Sendable {
        let locale: ErrorLocale
        let timeZoneID: String
    }

    // safety-audit: Foundation DateFormatter & ISO8601DateFormatter instances are exclusively accessed under OSAllocatedUnfairLock.
    private final class FormatterVault: @unchecked Sendable {
        let isoWithFraction: ISO8601DateFormatter
        let isoStandard: ISO8601DateFormatter
        var shortDateFormatters: [FormatterKey: DateFormatter] = [:]

        init() {
            let fraction = ISO8601DateFormatter()
            fraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            self.isoWithFraction = fraction

            let standard = ISO8601DateFormatter()
            standard.formatOptions = [.withInternetDateTime]
            self.isoStandard = standard
        }
    }

    private static let formatterLock = OSAllocatedUnfairLock<FormatterVault>(
        initialState: FormatterVault()
    )

    /// Parses standard ISO 8601 timestamps (with or without fractional seconds).
    public static func parseISO8601(_ raw: String?) -> Date? {
        guard let text = ResilientDecode.nonBlank(raw) else { return nil }
        return formatterLock.withLock { vault in
            if let date = vault.isoWithFraction.date(from: text) {
                return date
            }
            return vault.isoStandard.date(from: text)
        }
    }

    /// Formats a `Date` into canonical ISO 8601 UTC with fractional seconds using the shared formatter cache.
    public static func formatISO8601(_ date: Date) -> String {
        formatterLock.withLock { vault in
            vault.isoWithFraction.string(from: date)
        }
    }

    /// Formats an ISO 8601 timestamp relative to `referenceDate` using calm, short copy.
    public static func relativeTime(
        from iso8601: String?,
        relativeTo referenceDate: Date = Date(),
        locale: ErrorLocale = .zh
    ) -> String {
        guard let date = parseISO8601(iso8601) else {
            return ""
        }
        return relativeTime(from: date, relativeTo: referenceDate, locale: locale)
    }

    public static func relativeTime(
        from date: Date,
        relativeTo referenceDate: Date = Date(),
        locale: ErrorLocale = .zh
    ) -> String {
        let delta = referenceDate.timeIntervalSince(date)
        if delta < 0 {
            return shortDateTime(date, locale: locale)
        }
        if delta < 60 {
            return locale == .zh ? "刚刚" : "Just now"
        }
        let minutes = Int(delta / 60)
        if minutes < 60 {
            return locale == .zh ? "\(minutes) 分钟前" : "\(minutes)m ago"
        }
        let hours = Int(delta / 3600)
        if hours < 24 {
            return locale == .zh ? "\(hours) 小时前" : "\(hours)h ago"
        }
        let days = Int(delta / 86_400)
        if days < 7 {
            return locale == .zh ? "\(days) 天前" : "\(days)d ago"
        }
        return shortDateTime(date, locale: locale)
    }

    public static func shortDateTime(
        _ date: Date,
        locale: ErrorLocale = .zh,
        timeZone: TimeZone = .current
    ) -> String {
        let key = FormatterKey(locale: locale, timeZoneID: timeZone.identifier)
        return formatterLock.withLock { vault in
            if let cached = vault.shortDateFormatters[key] {
                return cached.string(from: date)
            }
            let formatter = DateFormatter()
            formatter.timeZone = timeZone
            formatter.locale = Locale(identifier: locale == .zh ? "zh_CN" : "en_US_POSIX")
            formatter.dateFormat = locale == .zh ? "MM-dd HH:mm" : "MMM d, HH:mm"
            vault.shortDateFormatters[key] = formatter
            return formatter.string(from: date)
        }
    }

    public static func byteSize(_ bytes: Int64) -> String {
        let clamped = max(Int64(0), bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let units = ["KB", "MB", "GB", "TB"]
        var value = Double(clamped) / 1024.0
        var unitIndex = 0
        while value >= 1024.0 && unitIndex < units.count - 1 {
            value /= 1024.0
            unitIndex += 1
        }
        if value >= 100 {
            return String(format: "%.0f %@", value, units[unitIndex])
        }
        return String(format: "%.1f %@", value, units[unitIndex])
    }

    /// Maps machine approval timeline action codes to calm human labels.
    public static func approvalAction(
        _ rawAction: String,
        locale: ErrorLocale = .zh
    ) -> String {
        switch rawAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "approval.created", "created":
            return locale == .zh ? "发起审批申请" : "Approval requested"
        case "approval.approved", "approved":
            return locale == .zh ? "已批准" : "Approved"
        case "approval.rejected", "rejected":
            return locale == .zh ? "已拒绝" : "Rejected"
        case "approval.decided", "decided":
            return locale == .zh ? "已完成审批" : "Decision recorded"
        case "approval.hitl_resumed", "hitl_resumed":
            return locale == .zh ? "已恢复后续执行" : "Execution resumed"
        case "approval.cancelled", "approval.canceled", "cancelled", "canceled":
            return locale == .zh ? "已撤销" : "Cancelled"
        case "approval.expired", "expired":
            return locale == .zh ? "已过期" : "Expired"
        default:
            return locale == .zh ? "状态已更新" : "Status updated"
        }
    }

    /// Joins at most two non-empty human segments with ` · ` so L0 copy never produces
    /// 3-segment machine chains (HCI v2.0 / `P0-07`).
    public static func joinCalm(_ parts: [String]) -> String {
        let clean = parts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return clean.prefix(2).joined(separator: " · ")
    }

    /// Formats a raw MIME content type (e.g. `text/markdown; charset=utf-8`) into a calm L0 badge label.
    public static func mimeTypeLabel(_ rawMime: String?, locale: ErrorLocale = .zh) -> String? {
        guard let trimmed = ResilientDecode.nonBlank(rawMime) else { return nil }
        let base = trimmed
            .split(separator: ";", maxSplits: 1)
            .first
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
        guard !base.isEmpty else { return nil }
        switch base {
        case "text/markdown", "text/x-markdown":
            return "Markdown"
        case "text/plain":
            return locale == .zh ? "纯文本" : "Plain Text"
        case "application/json", "text/json":
            return "JSON"
        case "text/csv":
            return "CSV"
        case "application/pdf":
            return "PDF"
        case "text/html":
            return "HTML"
        case "application/yaml", "text/yaml", "application/x-yaml":
            return "YAML"
        default:
            if base.hasPrefix("image/") {
                return locale == .zh ? "图片" : "Image"
            }
            if base.hasPrefix("audio/") {
                return locale == .zh ? "音频" : "Audio"
            }
            if base.hasPrefix("video/") {
                return locale == .zh ? "视频" : "Video"
            }
            return base.split(separator: "/").last.map { String($0).uppercased() } ?? base
        }
    }

    /// Maps common machine approval parameter keys to calm human labels.
    public static func approvalParameterLabel(_ rawKey: String, locale: ErrorLocale = .zh) -> String {
        let normalized = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalized {
        case "action":
            return locale == .zh ? "执行操作" : "Action"
        case "space_slug", "space":
            return locale == .zh ? "所属空间" : "Space"
        case "branch":
            return locale == .zh ? "目标分支" : "Branch"
        case "path", "file", "file_path":
            return locale == .zh ? "文件路径" : "Path"
        case "target":
            return locale == .zh ? "目标对象" : "Target"
        case "kind":
            return locale == .zh ? "类型" : "Kind"
        default:
            return rawKey
        }
    }
}
