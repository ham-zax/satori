pub mod budget;
pub mod framing;
pub mod requests;
pub mod unix;
pub mod protocol;
pub mod output;
pub mod watch;
pub mod process;
pub mod runtime;
pub mod broker;

pub fn shared_protocol_version() -> u32 {
    env!("SATORI_SHARED_RUNTIME_PROTOCOL_VERSION")
        .parse()
        .expect("the build must inject the existing shared runtime protocol integer")
}

pub fn protocol_version() -> u32 {
    env!("SATORI_NATIVE_RUNTIME_PROTOCOL_VERSION")
        .parse()
        .expect("the build must inject Core's native runtime protocol integer")
}
