//! Server-sent events, split on CR, LF or CRLF across arbitrary chunk boundaries.

#[derive(Debug, PartialEq)]
pub(crate) struct Frame {
    pub event: Option<String>,
    pub data: String,
}

/// Longest single line accepted, so a broken peer cannot exhaust memory.
const MAX_LINE: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Decoder {
    line: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    skip_lf: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("stream line exceeds {MAX_LINE} bytes")]
pub(crate) struct LineTooLong;

impl Decoder {
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Frame>, LineTooLong> {
        let mut frames = Vec::new();
        for &byte in chunk {
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                continue;
            }
            if byte == b'\n' || byte == b'\r' {
                self.skip_lf = byte == b'\r';
                frames.extend(self.end_line());
            } else if self.line.len() >= MAX_LINE {
                return Err(LineTooLong);
            } else {
                self.line.push(byte);
            }
        }
        Ok(frames)
    }

    /// The frames left when the body ends without a closing blank line.
    pub fn finish(&mut self) -> Vec<Frame> {
        let mut frames = Vec::new();
        if !self.line.is_empty() {
            frames.extend(self.end_line());
        }
        frames.extend(self.flush());
        frames
    }

    /// Whether an event was cut off before its blank line.
    pub fn pending(&self) -> bool {
        self.event.is_some()
            || !self.data.is_empty()
            || (!self.line.trim_ascii().is_empty() && !self.line.starts_with(b":"))
    }

    fn end_line(&mut self) -> Option<Frame> {
        let line = String::from_utf8_lossy(&self.line).into_owned();
        self.line.clear();
        if line.is_empty() {
            return self.flush();
        }
        let (field, value) = line.split_once(':').unwrap_or((&line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.event = Some(value.to_owned()),
            "data" => self.data.push(value.to_owned()),
            _ => {}
        }
        None
    }

    fn flush(&mut self) -> Option<Frame> {
        let event = self.event.take().filter(|name| !name.is_empty());
        if event.is_none() && self.data.is_empty() {
            return None;
        }
        Some(Frame {
            event,
            data: std::mem::take(&mut self.data).join("\n"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_survive_any_split_of_the_bytes() {
        let body = ": ping\r\nevent: a\r\ndata: {\"t\":\"é\"}\r\ndata: 2\r\n\r\ndata:last";
        let mut whole = Decoder::default();
        let mut expected = whole.push(body.as_bytes()).unwrap();
        expected.extend(whole.finish());
        assert_eq!(expected.len(), 2);
        assert_eq!(expected[0].data, "{\"t\":\"é\"}\n2");
        for size in 1..7 {
            let mut decoder = Decoder::default();
            let mut frames = Vec::new();
            for chunk in body.as_bytes().chunks(size) {
                frames.extend(decoder.push(chunk).unwrap());
            }
            frames.extend(decoder.finish());
            assert_eq!(frames, expected, "chunk size {size}");
        }
    }
}
