//! What to tell a model that called a tool it was not offered.

const MAX_NAMES: usize = 3;
/// How similar two names must be, of 1, for one to be a slip of the other.
const ALIKE: f64 = 0.6;
const FINDER: &str = "tool_search";

/// Case, separators and a namespace (`functions.read`) do not tell two names apart.
fn plain(name: &str) -> String {
    let name = name.rsplit(['.', ':', '/']).next().unwrap_or(name);
    let name = name.chars().filter(|c| c.is_alphanumeric());
    name.flat_map(char::to_lowercase).collect()
}

/// The offered names a caller may have meant, closest first.
fn closest<'a>(name: &str, offered: &[&'a str]) -> Vec<&'a str> {
    let wanted = plain(name);
    if wanted.len() < 2 {
        return Vec::new();
    }
    let mut found: Vec<(f64, &str)> = Vec::new();
    for candidate in offered {
        let alike = yp_tools::similarity(&wanted, &plain(candidate));
        if alike >= ALIKE {
            found.push((alike, candidate));
        }
    }
    found.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
    found.truncate(MAX_NAMES);
    found.into_iter().map(|(_, name)| name).collect()
}

/// `registered` holds every tool of the session, `offered` those in the model's request.
pub fn hint(name: &str, offered: &[&str], registered: &[String]) -> Option<String> {
    let can_load = offered.contains(&FINDER);
    if can_load && registered.iter().any(|held| held == name) {
        return Some(format!(
            "It is installed but not loaded: call {FINDER}({{names:[\"{name}\"],enable:true}}), then call it again."
        ));
    }
    let near = closest(name, offered);
    if !near.is_empty() {
        return Some(format!("Closest tools you can call: {}.", near.join(", ")));
    }
    can_load.then(|| format!("Find the tool for the job with {FINDER}({{query:\"…\"}})."))
}

#[cfg(test)]
mod tests {
    use super::hint;

    const OFFERED: [&str; 6] = ["bash", "edit", "read", "read_many", "tool_search", "write"];

    fn told(name: &str) -> String {
        hint(name, &OFFERED, &["git_info".to_owned()]).unwrap_or_default()
    }

    #[test]
    fn a_tool_that_is_not_loaded_is_said_to_be_loadable() {
        assert!(told("git_info").contains(r#"tool_search({names:["git_info"],enable:true})"#));
        // Without the finder the model cannot load it, so its name is not given away.
        assert_eq!(hint("git_info", &["read"], &["git_info".to_owned()]), None);
    }

    #[test]
    fn a_near_miss_names_what_can_be_called() {
        assert_eq!(told("read_file"), "Closest tools you can call: read.");
        assert_eq!(told("functions.Bash"), "Closest tools you can call: bash.");
        assert_eq!(told("writes"), "Closest tools you can call: write.");
    }

    #[test]
    fn an_unrelated_name_is_sent_to_the_finder_and_never_guessed() {
        assert!(told("calendar_create").starts_with("Find the tool"));
        assert_eq!(hint("calendar_create", &["read", "ls"], &[]), None);
        assert_eq!(hint("", &["read"], &[]), None);
    }
}
