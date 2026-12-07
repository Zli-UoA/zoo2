import Foundation

/// コードブロックの色分け。Web は highlight.js の `common` 同梱言語（`frontend/src/components/chat/messages/MfmContent.tsx`）を使う。
/// iOS は同じ言語名・別名を受け付け、コメント・文字列・数値と値・キーワードを言語ごとの規則で分類する（完全な構文解析ではない）。
/// 色の割り当ては Web の `styles.css` の `--syntax-*` と同じ（keyword/value/string/comment/symbol）。
enum MfmCodeSyntax {
    enum Kind: Int, Sendable { case comment = 1, string, keyword, value, symbol }

    struct Token: Equatable, Sendable {
        let range: NSRange
        let kind: Kind
    }

    /// 言語名（小文字）から正規の名前を引く。highlight.js common の別名に合わせる。未知の言語は nil。
    static func canonicalName(_ language: String) -> String? {
        aliases[language.trimmingCharacters(in: .whitespaces).lowercased()]
    }

    /// 色を付ける範囲。言語が未知なら nil（Web も通常のコードとして表示する）。色分けの対象でない言語は空配列。
    static func tokens(in source: String, language: String) -> [Token]? {
        guard let name = canonicalName(language) else { return nil }
        guard let grammar = grammar(for: name) else { return [] }
        let ns = source as NSString
        var result: [Token] = []
        for match in grammar.regex.matches(in: source, range: NSRange(location: 0, length: ns.length)) {
            for (index, kind) in grammar.kinds.enumerated() where match.range(at: index + 1).location != NSNotFound {
                result.append(Token(range: match.range(at: index + 1), kind: kind))
                break
            }
        }
        return result
    }

    // MARK: - 言語の別名（highlight.js common）

    private static let aliases: [String: String] = {
        let table: [String: [String]] = [
            "bash": ["bash", "sh", "zsh", "shell", "console"],
            "c": ["c", "h"],
            "cpp": ["cpp", "hpp", "cc", "hh", "c++", "h++", "cxx", "hxx"],
            "csharp": ["csharp", "cs", "c#"],
            "css": ["css"],
            "diff": ["diff", "patch"],
            "go": ["go", "golang"],
            "graphql": ["graphql", "gql"],
            "ini": ["ini", "toml"],
            "java": ["java", "jsp"],
            "javascript": ["javascript", "js", "jsx", "mjs", "cjs"],
            "json": ["json", "jsonc"],
            "kotlin": ["kotlin", "kt", "kts"],
            "less": ["less"],
            "lua": ["lua", "pluto"],
            "makefile": ["makefile", "mk", "mak", "make"],
            "markdown": ["markdown", "md", "mkdown", "mkd"],
            "objectivec": ["objectivec", "mm", "objc", "obj-c", "obj-c++", "objective-c++"],
            "perl": ["perl", "pl", "pm"],
            "php": ["php"],
            "php-template": ["php-template"],
            "plaintext": ["plaintext", "text", "txt"],
            "python": ["python", "py", "gyp", "ipython"],
            "python-repl": ["python-repl", "pycon"],
            "r": ["r"],
            "ruby": ["ruby", "rb", "gemspec", "podspec", "thor", "irb"],
            "rust": ["rust", "rs"],
            "scss": ["scss"],
            "sql": ["sql"],
            "swift": ["swift"],
            "typescript": ["typescript", "ts", "tsx", "mts", "cts"],
            "vbnet": ["vbnet", "vb"],
            "wasm": ["wasm"],
            "xml": ["xml", "html", "xhtml", "rss", "atom", "xjb", "xsd", "xsl", "plist", "wsf", "svg"],
            "yaml": ["yaml", "yml"],
        ]
        var result: [String: String] = [:]
        for (name, names) in table { for alias in names { result[alias] = name } }
        return result
    }()

    // MARK: - 規則

    private struct Grammar {
        let regex: NSRegularExpression
        let kinds: [Kind]
    }

    private final class Cache: @unchecked Sendable {
        private let lock = NSLock()
        private var values: [String: Grammar?] = [:]
        func value(_ name: String, build: () -> Grammar?) -> Grammar? {
            lock.lock(); defer { lock.unlock() }
            if let cached = values[name] { return cached }
            let built = build()
            values[name] = .some(built)
            return built
        }
    }
    private static let cache = Cache()

    private static func grammar(for name: String) -> Grammar? { cache.value(name) { build(name) } }

    private typealias Rule = (pattern: String, kind: Kind)

    /// `\/*`（正規表現リテラルの `\/` に続く `*`）はコメントの開始にしない。
    private static let slashComments: [Rule] = [(#"//[^\n]*"#, .comment), (#"(?<!\\)/\*[\s\S]*?(?:\*/|\z)"#, .comment)]
    private static let hashComment: [Rule] = [(#"#[^\n]*"#, .comment)]
    private static let doubleQuoted: Rule = (#""(?:\\.|[^"\\\n])*""#, .string)
    private static let singleQuoted: Rule = (#"'(?:\\.|[^'\\\n])*'"#, .string)
    private static let backQuoted: Rule = (#"`(?:\\.|[^`\\])*`"#, .string)
    private static let number: Rule = (#"\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b"#, .value)

    private static func words(_ list: String, kind: Kind, ignoreCase: Bool = false) -> Rule {
        let body = list.split(separator: " ").map { NSRegularExpression.escapedPattern(for: String($0)) }.joined(separator: "|")
        return ((ignoreCase ? "(?i:" : "(?:") + #"\b(?:"# + body + #")\b)"#, kind)
    }

    private static func build(_ name: String) -> Grammar? {
        var rules: [Rule] = []
        var options: NSRegularExpression.Options = []
        switch name {
        case "plaintext":
            return nil
        case "javascript", "typescript":
            rules = slashComments + [doubleQuoted, singleQuoted, backQuoted, number,
                words("true false null undefined NaN Infinity", kind: .value),
                words("break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new of return super switch this throw try typeof var void while with yield async await static get set from as", kind: .keyword)]
            if name == "typescript" {
                rules.append(words("interface type enum implements public private protected readonly abstract declare namespace keyof infer is satisfies string number boolean any unknown never object symbol bigint", kind: .keyword))
            }
        case "c", "cpp", "objectivec":
            rules = slashComments + [(#"^[ \t]*#[ \t]*\w+"#, .symbol), doubleQuoted, singleQuoted, number,
                words("true false NULL nullptr YES NO nil", kind: .value),
                words("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while", kind: .keyword)]
            if name == "cpp" {
                rules.append(words("alignas alignof bool catch class constexpr const_cast decltype delete dynamic_cast explicit export friend mutable namespace new noexcept operator override private protected public reinterpret_cast static_assert static_cast template this throw try typeid typename using virtual final concept requires co_await co_return co_yield", kind: .keyword))
            }
            if name == "objectivec" {
                rules.append(words("interface implementation end property protocol selector synthesize autoreleasepool id self super BOOL SEL IMP instancetype nonatomic strong weak copy assign readonly readwrite", kind: .keyword))
            }
            options.insert(.anchorsMatchLines)
        case "csharp", "java", "kotlin":
            rules = slashComments + [doubleQuoted, singleQuoted, number,
                words("true false null this base", kind: .value),
                words("abstract as assert break case catch char checked class const continue default delegate do double else enum event explicit extends extern final finally fixed float for foreach goto if implements implicit import in instanceof int interface internal is lock long namespace new object operator out override package params private protected public readonly ref return sealed short sizeof stackalloc static string strictfp struct super switch synchronized throw throws transient try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while async await record fun val when object companion data inner open lateinit by init typealias suspend inline yield", kind: .keyword)]
        case "go":
            rules = slashComments + [doubleQuoted, singleQuoted, backQuoted, number,
                words("true false nil iota", kind: .value),
                words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var", kind: .keyword)]
        case "rust":
            rules = slashComments + [doubleQuoted, number,
                words("true false None Some Ok Err", kind: .value),
                words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while macro_rules", kind: .keyword)]
        case "swift":
            rules = slashComments + [doubleQuoted, number,
                words("true false nil", kind: .value),
                words("actor any as associatedtype async await break case catch class continue convenience default defer deinit do else enum extension fallthrough fileprivate final for func guard if import in indirect init inout internal is lazy let mutating nonisolated open operator override precedencegroup private protocol public repeat rethrows return self Self set some static struct subscript super switch throw throws try typealias var weak where while willSet didSet get", kind: .keyword)]
        case "php", "php-template":
            rules = []
            if name == "php-template" { rules.append((#"<\?(?:php|=)|\?>"#, .keyword)) }
            rules += slashComments + hashComment + [doubleQuoted, singleQuoted, (#"\$\w+"#, .value), number,
                words("true false null TRUE FALSE NULL", kind: .value),
                words("abstract and as break case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global if implements include include_once instanceof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield", kind: .keyword)]
        case "python", "python-repl":
            rules = (name == "python-repl" ? [(#"^(?:>>>|\.\.\.)(?=[ \t]|$)"#, .value)] : []) + hashComment + [(#"(?:\"\"\"[\s\S]*?(?:\"\"\"|\z)|'''[\s\S]*?(?:'''|\z))"#, .string), doubleQuoted, singleQuoted, number,
                words("True False None", kind: .value),
                words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self", kind: .keyword)]
            if name == "python-repl" { options.insert(.anchorsMatchLines) }
        case "markdown":
            rules = [(#"^[ \t]*(?:```|~~~)[\s\S]*?(?:^[ \t]*(?:```|~~~)[^\n]*$|\z)"#, .comment), (#"^ {0,3}#{1,6}[ \t][^\n]*"#, .keyword),
                (#"`[^`\n]+`"#, .comment), (#"!?\[[^\[\]\n]*\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)"#, .string),
                (#"(?:\*\*|__)[^*_\n]+(?:\*\*|__)|(?<![\w*_])[*_][^*_\n]+[*_](?![\w*_])"#, .symbol),
                (#"^[ \t]*(?:[*+-]|\d+\.)[ \t]"#, .value), (#"^[ \t]*>[^\n]*"#, .comment)]
            options.insert(.anchorsMatchLines)
        case "wasm":
            rules = [(#";;[^\n]*"#, .comment), (#"\(;[\s\S]*?(?:;\)|\z)"#, .comment), doubleQuoted, (#"\$[\w.$!%&'*+/:<=>?@\\^`|~-]+"#, .value), number,
                (#"\b(?:i32|i64|f32|f64|v128)\.[a-z_0-9]+(?:/[a-z0-9_]+)?"#, .keyword),
                words("module func param result local global memory table type import export start elem data call call_indirect block loop if then else end br br_if br_table return drop select unreachable nop i32 i64 f32 f64 mut offset align", kind: .keyword)]
        case "ruby":
            rules = [(#"^=begin[\s\S]*?(?:^=end|\z)"#, .comment)] + hashComment + [doubleQuoted, singleQuoted, (#":[A-Za-z_]\w*[?!]?"#, .symbol), number,
                words("true false nil self", kind: .value),
                words("alias and begin break case class def do else elsif end ensure for if in module next not or redo rescue retry return super then undef unless until when while yield require require_relative include extend attr_accessor attr_reader attr_writer private protected public", kind: .keyword)]
            options.insert(.anchorsMatchLines)
        case "perl":
            rules = hashComment + [doubleQuoted, singleQuoted, (#"[$@%]\w+"#, .value), number,
                words("my our local sub if elsif else unless while until for foreach return last next redo use no package require and or not eq ne lt gt le ge cmp print say die warn", kind: .keyword)]
        case "lua":
            rules = [(#"--\[\[[\s\S]*?(?:\]\]|\z)"#, .comment), (#"--[^\n]*"#, .comment), doubleQuoted, singleQuoted, number,
                words("true false nil", kind: .value),
                words("and break do else elseif end for function goto if in local not or repeat return then until while", kind: .keyword)]
        case "r":
            rules = hashComment + [doubleQuoted, singleQuoted, number,
                words("TRUE FALSE NULL NA NaN Inf", kind: .value),
                words("if else repeat while function for in next break return library require", kind: .keyword)]
        case "bash", "makefile":
            rules = hashComment + [doubleQuoted, singleQuoted, (#"\$(?:\w+|\{[^}\n]*\}|\([^)\n]*\))"#, .value), number,
                words("if then else elif fi case esac for select while until do done in function time coproc local export readonly declare typeset unset return exit break continue source alias echo cd set shift ifeq ifneq ifdef ifndef endif include define endef", kind: .keyword)]
            if name == "makefile" { rules.insert((#"^[A-Za-z0-9_.%/-]+(?=[ \t]*:(?!=))"#, .symbol), at: 1); options.insert(.anchorsMatchLines) }
        case "sql":
            rules = [(#"--[^\n]*"#, .comment), (#"/\*[\s\S]*?(?:\*/|\z)"#, .comment), singleQuoted, doubleQuoted, number,
                words("true false null", kind: .value, ignoreCase: true),
                words("select from where join inner left right full outer cross on group by order having limit offset insert into values update set delete create alter drop table index view database schema primary key foreign references unique default not and or in is like between exists as distinct union all case when then else end begin commit rollback transaction with returning using asc desc int integer varchar text boolean timestamp date", kind: .keyword, ignoreCase: true)]
        case "yaml":
            // 引用符で囲んだキー（`: ` が続くもの）は、一般の文字列より先に値の色にする。
            let quotedKey = #"(?=[ \t]*:(?:\s|$))"#
            // YAML の単一引用符は `\` ではなく `''` でエスケープする。
            let yamlSingle = #"'(?:''|[^'\n])*'"#
            rules = hashComment + [(doubleQuoted.pattern + quotedKey, .value), (yamlSingle + quotedKey, .value), doubleQuoted, (yamlSingle, .string), (#"^[ \t-]*[\w./][\w.\-/ ]*(?=:(?:\s|$))"#, .value), number,
                words("true false null yes no on off", kind: .value)]
            options.insert(.anchorsMatchLines)
        case "ini":
            rules = [(#"^[ \t]*[#;][^\n]*"#, .comment), (#"^[ \t]*\[[^\]\n]*\]"#, .symbol), (#"^[ \t]*[\w.\-]+(?=[ \t]*=)"#, .keyword), doubleQuoted, singleQuoted, number,
                words("true false", kind: .value)]
            options.insert(.anchorsMatchLines)
        case "json":
            rules = slashComments + [(#""(?:\\.|[^"\\\n])*"(?=\s*:)"#, .value), doubleQuoted, number, words("true false null", kind: .value)]
        case "css", "scss", "less":
            rules = [(#"/\*[\s\S]*?(?:\*/|\z)"#, .comment)]
            if name != "css" { rules.append((#"//[^\n]*"#, .comment)) }
            rules += [doubleQuoted, singleQuoted,
                (#"@[\w-]+"#, .keyword), (#"#[0-9a-fA-F]{3,8}\b"#, .value), (#"\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg|fr)?\b"#, .value),
                (#"[.#][A-Za-z_][\w-]*+(?=[^{};]{0,128}\{)"#, .value), (#"(?<![\w-])[\w-]+(?=\s*:)"#, .value)]
        case "xml":
            rules = [(#"<!--[\s\S]*?(?:-->|\z)"#, .comment), (#"<!\[CDATA\[[\s\S]*?(?:\]\]>|\z)"#, .string), (#"<[!?][^>]*>"#, .value),
                (#"</?[A-Za-z][\w:.-]*"#, .symbol), doubleQuoted, singleQuoted, (#"(?<![\w:.-])[\w:.-]+(?==)"#, .value)]
        case "diff":
            rules = [(#"^(?:---|\+\+\+)[^\n]*"#, .comment), (#"^@@[^\n]*"#, .symbol), (#"^\+[^\n]*"#, .string), (#"^-[^\n]*"#, .keyword), (#"^(?:diff|index)[^\n]*"#, .value)]
            options.insert(.anchorsMatchLines)
        case "graphql":
            rules = hashComment + [(#"\"\"\"[\s\S]*?(?:\"\"\"|\z)"#, .string), doubleQuoted, number,
                (#"[$@]\w+"#, .value), words("true false null", kind: .value),
                words("query mutation subscription fragment on type interface union enum input scalar schema extend directive implements repeatable", kind: .keyword)]
        case "vbnet":
            rules = [(#"'[^\n]*"#, .comment), (#"\"(?:\"\"|[^\"\n])*\""#, .string), number,
                words("True False Nothing Me", kind: .value, ignoreCase: true),
                words("AddHandler As Boolean ByRef ByVal Call Case Catch Class Const Dim Do Each Else ElseIf End Enum Exit Finally For Friend Function Get If Imports In Inherits Integer Interface Is Let Loop Module Namespace New Next Not Of Option Optional Overrides Private Property Protected Public RaiseEvent ReadOnly Return Select Set Shared Static String Structure Sub Then Throw To Try Using When While With WriteOnly", kind: .keyword, ignoreCase: true)]
        default:
            return nil
        }
        // 先に書いた規則が同じ位置では優先される（コメント・文字列を先に置く）。
        let pattern = rules.map { "(" + $0.pattern + ")" }.joined(separator: "|")
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return nil }
        return Grammar(regex: regex, kinds: rules.map(\.kind))
    }
}
