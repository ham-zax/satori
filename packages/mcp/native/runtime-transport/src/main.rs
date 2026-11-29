use satori_runtime_transport::{protocol::Bootstrap, runtime, broker};
fn main() {
    let result = (|| {
        let serialized = std::env::var("SATORI_NATIVE_BOOTSTRAP").map_err(|_| "native runtime bootstrap is missing".to_owned())?;
        let bootstrap = Bootstrap::parse(serialized.as_bytes())?;
        match std::env::args().nth(1).as_deref() {
            Some("relay") => runtime::relay(bootstrap),
            Some("broker") => broker::run(bootstrap),
            _ => Err("native runtime mode must be relay or broker".into()),
        }
    })();
    if let Err(error) = result { eprintln!("[satori-native] {error}"); std::process::exit(1); }
}
