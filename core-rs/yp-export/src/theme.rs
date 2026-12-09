//! The colours of a page. The rules are those of `getResolvedThemeColors`, `getThemeExportColors`
//! and `deriveExportColors` in the JavaScript core. The two built-in themes are read from the
//! files the JavaScript core reads; a theme the user wrote is read from `<agent>/themes/<name>.json`
//! and checked against the same schema (`theme-json.js`).

use std::path::Path;

use serde_json::{Map, Value};

const DARK: &str = include_str!("../../../core/coding-agent/src/modes/interactive/theme/dark.json");
const LIGHT: &str =
    include_str!("../../../core/coding-agent/src/modes/interactive/theme/light.json");

/// Colour tokens a theme may leave out; every other token of `dark.json` is required.
const OPTIONAL: [&str; 5] = [
    "scrollbarTrack",
    "scrollbarThumb",
    "searchMatchBg",
    "searchMatchText",
    "thinkingMax",
];

type Fields = Map<String, Value>;

/// What the page template takes from a theme.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Theme {
    /// CSS custom properties, one declaration per line.
    pub vars: String,
    pub page_bg: String,
    pub card_bg: String,
    pub info_bg: String,
}

/// A colour once its variable references are followed: an index of the 256-colour palette, or
/// text that is empty (the terminal's own colour) or starts with `#`.
#[derive(Debug, Clone)]
enum Colour {
    Index(u8),
    Text(String),
}

impl Theme {
    /// The built-in theme a terminal with this `COLORFGBG` shows: light when its background
    /// is, else dark.
    pub fn for_terminal(colorfgbg: Option<&str>) -> Self {
        let (name, source) = if terminal_is_light(colorfgbg) {
            ("light", LIGHT)
        } else {
            ("dark", DARK)
        };
        let document = serde_json::from_str(source).expect("the built-in themes are valid JSON");
        Self::build(name, &document).expect("the built-in themes resolve")
    }

    /// The theme `name` names: `dark`, `light`, or a file of `themes_dir`.
    pub fn named(name: &str, themes_dir: &Path) -> Result<Self, String> {
        let source = match name {
            "dark" => DARK.to_owned(),
            "light" => LIGHT.to_owned(),
            // A name is a file name; nothing outside the themes folder is read.
            _ if name.is_empty() || name.contains(['/', '\\']) => {
                return Err(format!("Theme not found: {name}"));
            }
            _ => {
                let file = themes_dir.join(format!("{name}.json"));
                std::fs::read_to_string(&file).map_err(|_| format!("Theme not found: {name}"))?
            }
        };
        let document: Value =
            serde_json::from_str(source.strip_prefix('\u{feff}').unwrap_or(&source))
                .map_err(|error| format!("Failed to parse theme {name}: {error}"))?;
        if !matches!(name, "dark" | "light") {
            validate(name, &document)?;
        }
        Self::build(name, &document)
    }

    /// The theme of a front end that shows the `theme` setting: that theme when it loads, else
    /// dark, and with no setting the one that suits the terminal.
    pub fn from_setting(setting: Option<&str>, themes_dir: &Path, colorfgbg: Option<&str>) -> Self {
        match setting {
            // An automatic setting (`light/dark`) names no theme here.
            Some(name) if !name.contains('/') => Self::named(name, themes_dir)
                // A theme that does not load leaves dark, whatever the terminal is.
                .unwrap_or_else(|_| Self::for_terminal(None)),
            _ => Self::for_terminal(colorfgbg),
        }
    }

    fn build(name: &str, document: &Value) -> Result<Self, String> {
        let vars = document.get("vars").and_then(Value::as_object);
        let colors = resolve_colors(document, vars)?;
        // Terminal default colours have no colour on a page.
        let default_text = if name == "light" {
            "#000000"
        } else {
            "#e5e5e7"
        };
        let css: Vec<(&str, String)> = colors
            .iter()
            .map(|(key, colour)| {
                let text = match colour {
                    Colour::Index(index) => ansi256_to_hex(*index),
                    Colour::Text(text) if text.is_empty() => default_text.to_owned(),
                    Colour::Text(text) => text.clone(),
                };
                (key.as_str(), text)
            })
            .collect();
        let explicit = export_colors(document, vars);
        let base = css
            .iter()
            .find(|(key, _)| *key == "userMessageBg")
            .map_or("#343541", |(_, text)| text.as_str());
        let derived = derive(base);
        let [page_bg, card_bg, info_bg] =
            [0, 1, 2].map(|at| explicit[at].clone().unwrap_or_else(|| derived[at].clone()));
        let mut lines: Vec<String> = css
            .iter()
            .map(|(key, text)| format!("--{key}: {text};"))
            .collect();
        lines.push(format!("--exportPageBg: {page_bg};"));
        lines.push(format!("--exportCardBg: {card_bg};"));
        lines.push(format!("--exportInfoBg: {info_bg};"));
        Ok(Self {
            vars: lines.join("\n      "),
            page_bg,
            card_bg,
            info_bg,
        })
    }
}

fn is_colour_value(value: &Value) -> bool {
    match value {
        Value::String(_) => true,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|n| n.fract() == 0.0 && (0.0..=255.0).contains(&n)),
        _ => false,
    }
}

/// The check `validateThemeJson` makes of a theme a user wrote: a name without `/`, every
/// required colour token, and values that are text or a palette index.
fn validate(label: &str, document: &Value) -> Result<(), String> {
    let invalid = |why: String| format!("Invalid theme \"{label}\": {why}");
    let Some(root) = document.as_object() else {
        return Err(invalid("expected an object".to_owned()));
    };
    match root.get("name").and_then(Value::as_str) {
        None => return Err(invalid("\"name\" must be a string".to_owned())),
        Some(name) if name.contains('/') => {
            return Err(format!(
                "Invalid theme name \"{name}\": theme names cannot contain \"/\" because it is reserved for automatic light/dark theme settings."
            ));
        }
        Some(_) => {}
    }
    if root
        .get("$schema")
        .is_some_and(|schema| !schema.is_string())
    {
        return Err(invalid("\"$schema\" must be a string".to_owned()));
    }
    let Some(colors) = root.get("colors").and_then(Value::as_object) else {
        return Err(invalid("\"colors\" must be an object".to_owned()));
    };
    let reference: Value = serde_json::from_str(DARK).expect("the built-in themes are valid JSON");
    let required = reference["colors"]
        .as_object()
        .into_iter()
        .flat_map(Map::keys);
    let missing: Vec<&String> = required
        .filter(|token| !OPTIONAL.contains(&token.as_str()) && !colors.contains_key(*token))
        .collect();
    if !missing.is_empty() {
        let names: Vec<&str> = missing.iter().map(|token| token.as_str()).collect();
        return Err(invalid(format!(
            "missing colour tokens: {}",
            names.join(", ")
        )));
    }
    for key in ["vars", "export"] {
        if root.get(key).is_some_and(|table| !table.is_object()) {
            return Err(invalid(format!("\"{key}\" must be an object")));
        }
    }
    let export = root.get("export").and_then(Value::as_object);
    let given = colors
        .values()
        .chain(
            root.get("vars")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(Map::values),
        )
        .chain(
            ["pageBg", "cardBg", "infoBg"]
                .iter()
                .filter_map(|key| export.and_then(|section| section.get(*key))),
        );
    if given.into_iter().any(|value| !is_colour_value(value)) {
        return Err(invalid(
            "a colour must be text or an integer from 0 to 255".to_owned(),
        ));
    }
    Ok(())
}

/// Follows variable references: a number, empty text and text starting with `#` stand for
/// themselves.
fn follow(value: &Value, vars: Option<&Fields>, seen: &mut Vec<String>) -> Result<Colour, String> {
    match value {
        Value::Number(number) => number
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (0.0..=255.0).contains(n))
            .map(|n| Colour::Index(n as u8))
            .ok_or_else(|| format!("Invalid colour value: {number}")),
        Value::String(text) if text.is_empty() || text.starts_with('#') => {
            Ok(Colour::Text(text.clone()))
        }
        Value::String(name) => {
            if seen.contains(name) {
                return Err(format!("Circular variable reference detected: {name}"));
            }
            let next = vars
                .and_then(|vars| vars.get(name))
                .ok_or_else(|| format!("Variable reference not found: {name}"))?;
            seen.push(name.clone());
            follow(next, vars, seen)
        }
        other => Err(format!("Invalid colour value: {other}")),
    }
}

/// All colour tokens, followed to a colour, in the order the JavaScript core lists them: the
/// theme's own order, then the optional tokens it left out.
fn resolve_colors(
    document: &Value,
    vars: Option<&Fields>,
) -> Result<Vec<(String, Colour)>, String> {
    let mut colors = document
        .get("colors")
        .and_then(Value::as_object)
        .ok_or("The theme has no colors")?
        .clone();
    let fallbacks = [
        ("scrollbarTrack", "muted"),
        ("scrollbarThumb", "text"),
        ("thinkingMax", "thinkingXhigh"),
        ("searchMatchBg", "selectedBg"),
        ("searchMatchText", "text"),
    ];
    for (token, otherwise) in fallbacks {
        let held = colors
            .get(token)
            .filter(|held| !held.is_null())
            .or_else(|| colors.get(otherwise))
            .cloned()
            .ok_or_else(|| format!("The theme has no {token} or {otherwise}"))?;
        colors.insert(token.to_owned(), held);
    }
    let resolved: Vec<(String, Colour)> = colors
        .iter()
        .map(|(key, value)| Ok((key.clone(), follow(value, vars, &mut Vec::new())?)))
        .collect::<Result<_, String>>()?;
    // The terminal needs six hex digits wherever a colour is given as hex.
    for (key, colour) in &resolved {
        if let Colour::Text(text) = colour
            && !text.is_empty()
            && !is_hex_colour(text)
        {
            return Err(format!("Invalid hex color for {key}: {text}"));
        }
    }
    Ok(resolved)
}

/// `#` and six characters whose pairs begin with a hex digit, as `parseInt(pair, 16)` reads them.
fn is_hex_colour(text: &str) -> bool {
    let digits: Vec<char> = text.chars().skip(1).collect();
    digits.len() == 6 && digits.chunks(2).all(|pair| pair[0].is_ascii_hexdigit())
}

/// The three colours the theme gives for the page itself, where it gives them. A reference
/// that does not resolve voids all three.
fn export_colors(document: &Value, vars: Option<&Fields>) -> [Option<String>; 3] {
    let none = [None, None, None];
    let Some(section) = document.get("export").and_then(Value::as_object) else {
        return none;
    };
    let mut out = none.clone();
    for (slot, key) in out.iter_mut().zip(["pageBg", "cardBg", "infoBg"]) {
        let Some(value) = section.get(key) else {
            continue;
        };
        match follow(value, vars, &mut Vec::new()) {
            Ok(Colour::Index(index)) => *slot = Some(ansi256_to_hex(index)),
            Ok(Colour::Text(text)) if !text.is_empty() => *slot = Some(text),
            Ok(Colour::Text(_)) => {}
            Err(_) => return none,
        }
    }
    out
}

fn ansi256_to_hex(index: u8) -> String {
    const BASIC: [&str; 16] = [
        "#000000", "#800000", "#008000", "#808000", "#000080", "#800080", "#008080", "#c0c0c0",
        "#808080", "#ff0000", "#00ff00", "#ffff00", "#0000ff", "#ff00ff", "#00ffff", "#ffffff",
    ];
    match index {
        0..=15 => BASIC[index as usize].to_owned(),
        16..=231 => {
            let cube = index - 16;
            let level = |n: u8| if n == 0 { 0 } else { 55 + n * 40 };
            format!(
                "#{:02x}{:02x}{:02x}",
                level(cube / 36),
                level(cube % 36 / 6),
                level(cube % 6)
            )
        }
        232..=255 => {
            let gray = 8 + (index - 232) * 10;
            format!("#{gray:02x}{gray:02x}{gray:02x}")
        }
    }
}

fn rgb_of(hex: &str) -> Option<[u8; 3]> {
    let digits = hex.strip_prefix('#')?;
    if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let channel = |at: usize| u8::from_str_radix(&digits[at..at + 2], 16).ok();
    Some([channel(0)?, channel(2)?, channel(4)?])
}

/// Relative luminance, 0 (black) to 1 (white).
fn luminance([r, g, b]: [u8; 3]) -> f64 {
    let linear = |channel: u8| {
        let c = f64::from(channel) / 255.0;
        if c <= 0.03928 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/// Whether `COLORFGBG` (`foreground;background`, the background last) names a light background.
fn terminal_is_light(colorfgbg: Option<&str>) -> bool {
    let background = colorfgbg
        .unwrap_or_default()
        .split(';')
        .rev()
        .find_map(|part| {
            let trimmed = part.trim();
            let digits = trimmed.strip_prefix('+').unwrap_or(trimmed);
            let end = digits
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(digits.len());
            digits[..end].parse::<u8>().ok()
        });
    background
        .and_then(|index| rgb_of(&ansi256_to_hex(index)))
        .is_some_and(|rgb| luminance(rgb) >= 0.5)
}

/// Page, card and info colours from the colour of a user message, for a theme that gives none.
fn derive(base: &str) -> [String; 3] {
    let Some(rgb @ [r, g, b]) = rgb_of(base) else {
        return [
            "rgb(24, 24, 30)".to_owned(),
            "rgb(30, 30, 36)".to_owned(),
            "rgb(60, 55, 40)".to_owned(),
        ];
    };
    let scaled = |factor: f64| {
        let channel = |c: u8| (f64::from(c) * factor).round().clamp(0.0, 255.0) as u8;
        format!("rgb({}, {}, {})", channel(r), channel(g), channel(b))
    };
    let (r, g, b) = (u16::from(r), u16::from(g), u16::from(b));
    if luminance(rgb) > 0.5 {
        [
            scaled(0.96),
            base.to_owned(),
            format!(
                "rgb({}, {}, {})",
                (r + 10).min(255),
                (g + 5).min(255),
                b.saturating_sub(20)
            ),
        ]
    } else {
        [
            scaled(0.7),
            scaled(0.85),
            format!("rgb({}, {}, {})", (r + 20).min(255), (g + 15).min(255), b),
        ]
    }
}
