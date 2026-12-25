import Foundation

public struct MarkdownOrderedItem: Sendable, Equatable, Hashable {
    public let number: Int
    public let text: String

    public init(number: Int, text: String) {
        self.number = number
        self.text = text
    }
}

public enum MarkdownBlock: Sendable, Equatable, Hashable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case bulletList(items: [String])
    case orderedList(items: [MarkdownOrderedItem])
    case blockquote(text: String)
    case codeBlock(language: String?, code: String)
    case divider
}

/// Pure block-level Markdown splitter supporting streaming unclosed code fences (` ``` ` and `~~~`),
/// ATX headings H1-H6, bullet/numbered lists with wrapped continuations, blockquotes, dividers, and paragraphs.
public enum MarkdownBlockParser {
    public static func parse(_ raw: String) -> [MarkdownBlock] {
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [MarkdownBlock] = []
        var idx = 0

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                idx += 1
                continue
            }

            if let fence = parseOpeningFence(trimmed) {
                idx += 1
                var codeLines: [String] = []
                while idx < lines.count {
                    if isClosingFence(lines[idx].trimmingCharacters(in: .whitespaces), marker: fence.marker, minLength: fence.length) {
                        idx += 1
                        break
                    }
                    codeLines.append(lines[idx])
                    idx += 1
                }
                blocks.append(.codeBlock(language: fence.language, code: codeLines.joined(separator: "\n")))
                continue
            }

            if isDivider(trimmed) {
                blocks.append(.divider)
                idx += 1
                continue
            }

            if let (level, text) = parseHeading(trimmed) {
                blocks.append(.heading(level: level, text: text))
                idx += 1
                continue
            }

            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while idx < lines.count {
                    let qTrim = lines[idx].trimmingCharacters(in: .whitespaces)
                    guard qTrim.hasPrefix(">") else { break }
                    var inner = String(qTrim.dropFirst())
                    if inner.hasPrefix(" ") { inner.removeFirst() }
                    quoteLines.append(inner)
                    idx += 1
                }
                blocks.append(.blockquote(text: quoteLines.joined(separator: "\n")))
                continue
            }

            if parseBulletItem(trimmed) != nil {
                var items: [String] = []
                while idx < lines.count {
                    let rawLine = lines[idx]
                    let t = rawLine.trimmingCharacters(in: .whitespaces)
                    if let item = parseBulletItem(t) {
                        items.append(item)
                        idx += 1
                    } else if !t.isEmpty, isIndentedContinuation(rawLine), !items.isEmpty {
                        items[items.count - 1] += "\n" + t
                        idx += 1
                    } else {
                        break
                    }
                }
                blocks.append(.bulletList(items: items))
                continue
            }

            if parseOrderedItem(trimmed) != nil {
                var items: [MarkdownOrderedItem] = []
                while idx < lines.count {
                    let rawLine = lines[idx]
                    let t = rawLine.trimmingCharacters(in: .whitespaces)
                    if let item = parseOrderedItem(t) {
                        items.append(item)
                        idx += 1
                    } else if !t.isEmpty, isIndentedContinuation(rawLine), let last = items.last {
                        items[items.count - 1] = MarkdownOrderedItem(number: last.number, text: last.text + "\n" + t)
                        idx += 1
                    } else {
                        break
                    }
                }
                blocks.append(.orderedList(items: items))
                continue
            }

            var paraLines: [String] = [line]
            idx += 1
            while idx < lines.count {
                let nextTrim = lines[idx].trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty
                    || parseOpeningFence(nextTrim) != nil
                    || isDivider(nextTrim)
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || parseBulletItem(nextTrim) != nil
                    || parseOrderedItem(nextTrim) != nil
                {
                    break
                }
                paraLines.append(lines[idx])
                idx += 1
            }
            blocks.append(.paragraph(text: paraLines.joined(separator: "\n")))
        }

        return blocks
    }

    private struct CodeFenceOpener {
        let marker: Character
        let length: Int
        let language: String?
    }

    private static func parseOpeningFence(_ trimmed: String) -> CodeFenceOpener? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        let count = trimmed.prefix(while: { $0 == first }).count
        guard count >= 3 else { return nil }
        let info = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        // Per CommonMark, backtick fence info strings cannot contain backticks (prevents misparsing inline ```code``` spans).
        if first == "`" && info.contains("`") {
            return nil
        }
        return CodeFenceOpener(marker: first, length: count, language: info.isEmpty ? nil : info)
    }

    private static func isClosingFence(_ trimmed: String, marker: Character, minLength: Int) -> Bool {
        let count = trimmed.prefix(while: { $0 == marker }).count
        guard count >= minLength else { return false }
        return trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func isDivider(_ trimmed: String) -> Bool {
        let nonSpaces = trimmed.filter { !$0.isWhitespace }
        guard nonSpaces.count >= 3 else { return false }
        let unique = Set(nonSpaces)
        return unique.count == 1 && (unique.contains("-") || unique.contains("*") || unique.contains("_"))
    }

    private static func parseHeading(_ trimmed: String) -> (Int, String)? {
        let hashes = trimmed.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes) else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        let title = rest.trimmingCharacters(in: .whitespaces)
        return title.isEmpty ? nil : (hashes, title)
    }

    private static func parseBulletItem(_ trimmed: String) -> String? {
        for prefix in ["- ", "* ", "+ ", "• "] {
            if trimmed.hasPrefix(prefix) {
                let body = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                return body.isEmpty ? nil : body
            }
        }
        return nil
    }

    private static func parseOrderedItem(_ trimmed: String) -> MarkdownOrderedItem? {
        let digits = trimmed.prefix(while: \.isNumber)
        guard !digits.isEmpty, let num = Int(digits) else { return nil }
        let rest = trimmed.dropFirst(digits.count)
        guard rest.hasPrefix(". ") else { return nil }
        let body = String(rest.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        return body.isEmpty ? nil : MarkdownOrderedItem(number: num, text: body)
    }

    private static func isIndentedContinuation(_ rawLine: String) -> Bool {
        rawLine.hasPrefix("  ") || rawLine.hasPrefix("\t")
    }
}
