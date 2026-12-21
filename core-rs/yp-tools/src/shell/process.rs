//! Running a child to its end: pipes polled on one thread, so a slow reader slows the
//! command instead of filling memory, and the whole process tree killed on stop.

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::Abort;

/// Time allowed for output after exit when something else still holds the pipes.
const EXIT_GRACE: Duration = Duration::from_millis(100);
const WAIT: Duration = Duration::from_millis(10);
const GIB: f64 = (1u64 << 30) as f64;

static RUNNING: Mutex<Option<HashSet<u32>>> = Mutex::new(None);

fn running() -> MutexGuard<'static, Option<HashSet<u32>>> {
    RUNNING.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// For shutdown: no command outlives the harness.
pub fn kill_running_commands() {
    for pid in running().take().unwrap_or_default() {
        kill_tree(pid);
    }
}

fn kill_tree(pid: u32) {
    #[cfg(unix)]
    // SAFETY: plain signal calls; a pid that is gone only makes them fail.
    unsafe {
        let pid = pid as libc::pid_t;
        if pid > 0 && libc::kill(-pid, libc::SIGKILL) != 0 {
            libc::kill(pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        // A failure leaves the direct child, which the caller still kills.
        let _ = hidden(&mut Command::new(format!("{root}\\System32\\taskkill.exe")))
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// On Windows: no console window, and no copy of this process's own input and output.
pub fn hidden(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        keep_stdio_private();
        std::os::windows::process::CommandExt::creation_flags(command, 0x0800_0000);
    }
    command
}

/// As Node does at startup. A process that outlives its call would otherwise hold this
/// process's output open, and its reader would wait for that process to end.
#[cfg(windows)]
fn keep_stdio_private() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let handles = [
            io::stdin().as_raw_handle(),
            io::stdout().as_raw_handle(),
            io::stderr().as_raw_handle(),
        ];
        for handle in handles {
            // SAFETY: only a flag changes; a missing handle makes the call fail.
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
    });
}

/// A session of its own, so one signal reaches every descendant.
fn detach(command: &mut Command) {
    #[cfg(unix)]
    // SAFETY: `setsid` is async-signal-safe and allocates nothing.
    unsafe {
        std::os::unix::process::CommandExt::pre_exec(command, || {
            libc::setsid();
            Ok(())
        });
    }
    hidden(command);
}

/// The output of a short helper command, or nothing if it fails or hangs.
pub fn capture(command: &mut Command, limit: Duration) -> Option<String> {
    let mut child = hidden(command)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if started.elapsed() < limit => std::thread::sleep(WAIT),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut text = String::new();
    child
        .stdout?
        .take(64 * 1024)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

fn disk_setting(name: &str, fallback: f64) -> u64 {
    let value = std::env::var(name)
        .ok()
        .filter(|raw| !raw.is_empty())
        .and_then(|raw| raw.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .unwrap_or(fallback);
    (value * GIB) as u64
}

/// Caps any single file a bash command writes.
pub fn file_size_limit() -> String {
    let max = disk_setting("PI_MAX_FILE_GB", 32.0);
    if max == 0 || cfg!(windows) {
        return String::new();
    }
    format!("ulimit -f {} 2>/dev/null\n", max / 1024)
}

#[cfg(unix)]
fn disk_available(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `path` is a C string and `stats` is a plain out struct.
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    // The field widths differ between systems.
    #[allow(clippy::unnecessary_cast)]
    Some((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[cfg(windows)]
fn disk_available(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: `wide` ends in a zero and `free` is a plain out value.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

/// Stops a runaway writer before it fills the disk.
struct DiskWatch<'a> {
    path: &'a Path,
    start: Option<u64>,
    budget: u64,
    reserve: u64,
    checked: Instant,
}

impl<'a> DiskWatch<'a> {
    fn new(path: &'a Path) -> Self {
        Self {
            path,
            start: disk_available(path),
            budget: disk_setting("PI_DISK_BUDGET_GB", 40.0),
            reserve: disk_setting("PI_DISK_RESERVE_GB", 10.0),
            checked: Instant::now(),
        }
    }

    fn tripped(&mut self) -> Option<String> {
        if self.checked.elapsed() < Duration::from_millis(250) {
            return None;
        }
        self.checked = Instant::now();
        let free = disk_available(self.path)?;
        let used = self.start?.saturating_sub(free);
        let gib = |bytes: u64| format!("{:.1} GiB", bytes as f64 / GIB);
        if self.budget > 0 && used > self.budget {
            return Some(format!(
                "command consumed {} of disk, over the {} per-command budget",
                gib(used),
                gib(self.budget)
            ));
        }
        (self.reserve > 0 && free < self.reserve && used > 256 << 20).then(|| {
            format!(
                "free disk fell to {}, below the {} reserve, while the command kept writing",
                gib(free),
                gib(self.reserve)
            )
        })
    }
}

#[derive(Clone)]
pub enum Stop {
    Abort,
    Timeout,
    Disk(String),
}

pub struct End {
    /// Nothing when a signal ended the command.
    pub exit_code: Option<i32>,
    pub stop: Option<Stop>,
}

pub enum Event<'a> {
    /// Bytes from stdout (0) or stderr (1).
    Data(usize, &'a [u8]),
    /// The command is being killed; its output is no longer complete.
    Stopped,
    Idle,
}

/// Bytes ready now: `None` once the pipe is closed, zero when there is nothing yet.
#[cfg(unix)]
fn read_ready(pipe: &mut File, buffer: &mut [u8]) -> Option<usize> {
    use std::os::fd::AsRawFd;
    let mut poll = libc::pollfd {
        fd: pipe.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid pollfd, no waiting.
    if unsafe { libc::poll(&mut poll, 1, 0) } <= 0 {
        return Some(0);
    }
    match pipe.read(buffer) {
        Ok(0) => None,
        Ok(read) => Some(read),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Some(0),
        Err(_) => None,
    }
}

#[cfg(windows)]
fn read_ready(pipe: &mut File, buffer: &mut [u8]) -> Option<usize> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;
    let mut ready = 0;
    // SAFETY: the handle is open and only the available count is asked for.
    let open = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut ready,
            std::ptr::null_mut(),
        )
    };
    if open == 0 {
        return None;
    }
    let wanted = buffer.len().min(ready as usize);
    if wanted == 0 {
        return Some(0);
    }
    pipe.read(&mut buffer[..wanted])
        .ok()
        .filter(|read| *read > 0)
}

#[cfg(unix)]
use std::os::fd::OwnedFd as Owned;
#[cfg(windows)]
use std::os::windows::io::OwnedHandle as Owned;

fn pipe_file(pipe: impl Into<Owned>) -> File {
    File::from(pipe.into())
}

fn exit_code(child: &mut Child) -> io::Result<Option<Option<i32>>> {
    Ok(child.try_wait()?.map(|status| status.code()))
}

pub fn run(
    mut command: Command,
    input: Option<String>,
    cwd: &Path,
    timeout: Option<Duration>,
    abort: &Abort,
    mut on_event: impl FnMut(Event),
) -> io::Result<End> {
    detach(&mut command);
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let pid = child.id();
    running().get_or_insert_default().insert(pid);
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        // The shell may close its input early; that is its choice.
        std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    }
    let mut pipes = [
        child.stdout.take().map(pipe_file),
        child.stderr.take().map(pipe_file),
    ];
    let started = Instant::now();
    let mut disk = DiskWatch::new(cwd);
    let mut buffer = vec![0; 64 * 1024];
    let mut stop = None;
    let mut exited: Option<(Option<i32>, Instant)> = None;

    let result = loop {
        if stop.is_none() {
            stop = if abort.is_aborted() {
                Some(Stop::Abort)
            } else if timeout.is_some_and(|limit| started.elapsed() >= limit) {
                Some(Stop::Timeout)
            } else {
                disk.tripped().map(Stop::Disk)
            };
            if stop.is_some() {
                kill_tree(pid);
                // Covers a tree kill that could not run.
                let _ = child.kill();
                on_event(Event::Stopped);
            }
        }
        if exited.is_none() {
            match exit_code(&mut child) {
                Ok(code) => exited = code.map(|code| (code, Instant::now())),
                Err(error) => break Err(error),
            }
        }
        let mut read_any = false;
        for (stream, slot) in pipes.iter_mut().enumerate() {
            let Some(pipe) = slot else { continue };
            match read_ready(pipe, &mut buffer) {
                None => *slot = None,
                Some(0) => {}
                Some(read) => {
                    read_any = true;
                    on_event(Event::Data(stream, &buffer[..read]));
                }
            }
        }
        if let Some((code, since)) = &mut exited {
            if read_any && stop.is_none() {
                *since = Instant::now();
            }
            if pipes.iter().all(Option::is_none) || since.elapsed() >= EXIT_GRACE {
                break Ok(*code);
            }
        }
        if !read_any {
            on_event(Event::Idle);
            std::thread::sleep(WAIT);
        }
    };
    if let Some(set) = running().as_mut() {
        set.remove(&pid);
    }
    result.map(|exit_code| End { exit_code, stop })
}
