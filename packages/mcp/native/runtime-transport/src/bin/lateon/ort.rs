use std::ffi::{c_char, c_int, c_uint, c_void, CStr, CString};
use std::ptr::{self, NonNull};
use std::{mem, slice};

const API_VERSION: u32 = 30;
const LOG_WARNING: c_uint = 2;
const SEQUENTIAL: c_uint = 0;
const OPTIMIZE_ALL: c_uint = 99;
const ARENA_ALLOCATOR: c_int = 1;
const DEFAULT_MEMORY: c_int = 0;
const FLOAT32: c_uint = 1;
const INT64: c_uint = 7;

macro_rules! opaque_types {
    ($($name:ident),+ $(,)?) => {$(
        #[repr(C)]
        struct $name {
            _opaque: [u8; 0],
        }
    )+};
}

opaque_types!(Env, Status, OrtSession, Options, RunOptions, MemoryInfo, Value, ShapeInfo);

type Release<T> = unsafe extern "C" fn(*mut T);

#[repr(C)]
struct ApiBase {
    get_api: unsafe extern "C" fn(u32) -> *const Api,
}

// Prefix of OrtApi in ONNX Runtime v1.30.0's onnxruntime_c_api.h. On Linux,
// function and data pointers have the same slot size and alignment.
#[repr(C)]
struct Api {
    _slots_0_1: [*const c_void; 2],
    get_error_message: unsafe extern "C" fn(*const Status) -> *const c_char,
    create_env: unsafe extern "C" fn(c_uint, *const c_char, *mut *mut Env) -> *mut Status,
    _slots_4_6: [*const c_void; 3],
    create_session: unsafe extern "C" fn(
        *const Env,
        *const c_char,
        *const Options,
        *mut *mut OrtSession,
    ) -> *mut Status,
    _slot_8: *const c_void,
    run: unsafe extern "C" fn(
        *mut OrtSession,
        *const RunOptions,
        *const *const c_char,
        *const *const Value,
        usize,
        *const *const c_char,
        usize,
        *mut *mut Value,
    ) -> *mut Status,
    create_options: unsafe extern "C" fn(*mut *mut Options) -> *mut Status,
    _slots_11_12: [*const c_void; 2],
    set_execution_mode: unsafe extern "C" fn(*mut Options, c_uint) -> *mut Status,
    _slots_14_17: [*const c_void; 4],
    enable_cpu_arena: unsafe extern "C" fn(*mut Options) -> *mut Status,
    _slots_19_22: [*const c_void; 4],
    set_graph_optimization: unsafe extern "C" fn(*mut Options, c_uint) -> *mut Status,
    set_intra_threads: unsafe extern "C" fn(*mut Options, c_int) -> *mut Status,
    set_inter_threads: unsafe extern "C" fn(*mut Options, c_int) -> *mut Status,
    _slots_26_48: [*const c_void; 23],
    create_tensor: unsafe extern "C" fn(
        *const MemoryInfo,
        *mut c_void,
        usize,
        *const i64,
        usize,
        c_uint,
        *mut *mut Value,
    ) -> *mut Status,
    is_tensor: unsafe extern "C" fn(*const Value, *mut c_int) -> *mut Status,
    get_tensor_data: unsafe extern "C" fn(*mut Value, *mut *mut c_void) -> *mut Status,
    _slots_52_59: [*const c_void; 8],
    get_element_type: unsafe extern "C" fn(*const ShapeInfo, *mut c_uint) -> *mut Status,
    get_rank: unsafe extern "C" fn(*const ShapeInfo, *mut usize) -> *mut Status,
    get_dimensions: unsafe extern "C" fn(*const ShapeInfo, *mut i64, usize) -> *mut Status,
    _slots_63_64: [*const c_void; 2],
    get_shape: unsafe extern "C" fn(*const Value, *mut *mut ShapeInfo) -> *mut Status,
    _slots_66_68: [*const c_void; 3],
    create_cpu_memory: unsafe extern "C" fn(c_int, c_int, *mut *mut MemoryInfo) -> *mut Status,
    _slots_70_91: [*const c_void; 22],
    release_env: Release<Env>,
    release_status: Release<Status>,
    release_memory: Release<MemoryInfo>,
    release_session: Release<OrtSession>,
    release_value: Release<Value>,
    _slots_97_98: [*const c_void; 2],
    release_shape: Release<ShapeInfo>,
    release_options: Release<Options>,
}

struct Library(NonNull<c_void>);

impl Drop for Library {
    fn drop(&mut self) {
        // SAFETY: This is the successful dlopen reference owned by this guard.
        unsafe { libc::dlclose(self.0.as_ptr()) };
    }
}

struct Runtime {
    api: NonNull<Api>,
    _library: Library,
}

impl Runtime {
    fn load(path: &CStr) -> Result<Self, String> {
        // SAFETY: The caller supplies a trusted Linux ONNX Runtime library.
        unsafe {
            let handle = libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            let library = Library(NonNull::new(handle).ok_or_else(|| loader_error("dlopen"))?);
            libc::dlerror();
            let entry = libc::dlsym(handle, c"OrtGetApiBase".as_ptr());
            if entry.is_null() {
                return Err(loader_error("OrtGetApiBase"));
            }
            let get_base: unsafe extern "C" fn() -> *const ApiBase = mem::transmute(entry);
            let base = get_base().as_ref().ok_or("OrtGetApiBase returned null")?;
            let api = NonNull::new((base.get_api)(API_VERSION).cast_mut())
                .ok_or_else(|| format!("ONNX Runtime does not support C API {API_VERSION}"))?;
            Ok(Self {
                api,
                _library: library,
            })
        }
    }

    fn api(&self) -> &Api {
        // SAFETY: The API table is immutable and the owning library is still loaded.
        unsafe { self.api.as_ref() }
    }
}

fn loader_error(operation: &str) -> String {
    // SAFETY: dlerror's thread-local string is read before any further loader calls.
    unsafe {
        let error = libc::dlerror();
        if error.is_null() {
            format!("{operation} failed")
        } else {
            format!("{operation}: {}", CStr::from_ptr(error).to_string_lossy())
        }
    }
}

struct Owned<T> {
    ptr: NonNull<T>,
    release: Release<T>,
}

impl<T> Owned<T> {
    fn as_ptr(&self) -> *mut T {
        self.ptr.as_ptr()
    }
}

impl<T> Drop for Owned<T> {
    fn drop(&mut self) {
        // SAFETY: The pointer is owned and the associated ORT library is alive.
        unsafe { (self.release)(self.as_ptr()) };
    }
}

impl Api {
    // status must be null or an owned status from this API.
    unsafe fn check(&self, operation: &str, status: *mut Status) -> Result<(), String> {
        let Some(ptr) = NonNull::new(status) else {
            return Ok(());
        };
        let status = Owned {
            ptr,
            release: self.release_status,
        };
        let message = unsafe { CStr::from_ptr((self.get_error_message)(status.as_ptr())) };
        Err(format!("{operation}: {}", message.to_string_lossy()))
    }

    // The call must return an owned handle on success, with the matching release function.
    unsafe fn take<T>(
        &self,
        operation: &str,
        release: Release<T>,
        call: impl FnOnce(*mut *mut T) -> *mut Status,
    ) -> Result<Owned<T>, String> {
        let mut ptr = ptr::null_mut();
        unsafe { self.check(operation, call(&mut ptr))? };
        let ptr = NonNull::new(ptr).ok_or_else(|| format!("{operation} returned null"))?;
        Ok(Owned { ptr, release })
    }
}

pub struct Session {
    // Rust drops fields in order. The environment and library outlive the session.
    session: Owned<OrtSession>,
    memory: Owned<MemoryInfo>,
    _env: Owned<Env>,
    runtime: Runtime,
    input_names: [CString; 2],
    output_name: CString,
    dimensions: i64,
}

// SAFETY: CPU ORT sessions support concurrent Run calls. The configuration and
// memory descriptor are immutable, each call owns its buffers and values, and
// all handles and the library can be released from any thread after the last use.
unsafe impl Send for Session {}
unsafe impl Sync for Session {}

impl Session {
    /// Loads a trusted ONNX Runtime library and a CPU model.
    pub fn new(
        library: &str,
        model: &str,
        input_ids: &str,
        attention_mask: &str,
        output: &str,
        dimensions: usize,
    ) -> Result<Self, String> {
        let c_string = |label: &str, value: &str| {
            CString::new(value).map_err(|_| format!("{label} contains a NUL byte"))
        };
        let library = c_string("library path", library)?;
        let model = c_string("model path", model)?;
        let input_names = [
            c_string("input IDs name", input_ids)?,
            c_string("attention mask name", attention_mask)?,
        ];
        let output_name = c_string("output name", output)?;
        let dimensions = i64::try_from(dimensions)
            .ok()
            .filter(|&value| value > 0)
            .ok_or("invalid output dimensions")?;

        let runtime = Runtime::load(&library)?;
        let api = runtime.api();
        // SAFETY: All out parameters point to writable slots, names are C strings,
        // and each successful handle is paired with its ORT release function.
        unsafe {
            let env = api.take("CreateEnv", api.release_env, |out| {
                (api.create_env)(LOG_WARNING, c"satori-lateon".as_ptr(), out)
            })?;
            let options = api.take("CreateSessionOptions", api.release_options, |out| {
                (api.create_options)(out)
            })?;
            let opts = options.as_ptr();
            api.check("EnableCpuMemArena", (api.enable_cpu_arena)(opts))?;
            api.check("SetIntraOpNumThreads", (api.set_intra_threads)(opts, 1))?;
            api.check("SetInterOpNumThreads", (api.set_inter_threads)(opts, 1))?;
            api.check(
                "SetSessionExecutionMode",
                (api.set_execution_mode)(opts, SEQUENTIAL),
            )?;
            api.check(
                "SetSessionGraphOptimizationLevel",
                (api.set_graph_optimization)(opts, OPTIMIZE_ALL),
            )?;
            let memory = api.take("CreateCpuMemoryInfo", api.release_memory, |out| {
                (api.create_cpu_memory)(ARENA_ALLOCATOR, DEFAULT_MEMORY, out)
            })?;
            let session = api.take("CreateSession", api.release_session, |out| {
                (api.create_session)(env.as_ptr(), model.as_ptr(), opts, out)
            })?;
            drop(options);
            Ok(Self {
                session,
                memory,
                _env: env,
                runtime,
                input_names,
                output_name,
                dimensions,
            })
        }
    }

    pub fn run(&self, ids: &[i64], mask: &[i64]) -> Result<Vec<f32>, String> {
        if ids.is_empty() || ids.len() != mask.len() {
            return Err("expected nonempty input IDs and attention mask of equal length".into());
        }
        let len = i64::try_from(ids.len()).map_err(|_| "input length exceeds i64")?;
        let count = ids
            .len()
            .checked_mul(self.dimensions as usize)
            .filter(|&count| count <= isize::MAX as usize / mem::size_of::<f32>())
            .ok_or("output tensor is too large")?;
        let shape = [1, len];
        let mut ids = ids.to_vec();
        let mut mask = mask.to_vec();
        let api = self.runtime.api();

        // SAFETY: The input values borrow disjoint writable buffers through Run
        // and are released before those buffers. All names and sizes match their
        // respective arrays. Run allocates its output through the CPU provider.
        unsafe {
            let tensor = |data: &mut [i64]| {
                api.take("CreateTensorWithDataAsOrtValue", api.release_value, |out| {
                    (api.create_tensor)(
                        self.memory.as_ptr(),
                        data.as_mut_ptr().cast(),
                        mem::size_of_val(data),
                        shape.as_ptr(),
                        shape.len(),
                        INT64,
                        out,
                    )
                })
            };
            let ids_value = tensor(&mut ids)?;
            let mask_value = tensor(&mut mask)?;
            let input_names = self.input_names.each_ref().map(|name| name.as_ptr());
            let inputs = [
                ids_value.as_ptr().cast_const(),
                mask_value.as_ptr().cast_const(),
            ];
            let output_name = self.output_name.as_ptr();
            let output = api.take("Run", api.release_value, |out| {
                (api.run)(
                    self.session.as_ptr(),
                    ptr::null(),
                    input_names.as_ptr(),
                    inputs.as_ptr(),
                    inputs.len(),
                    &output_name,
                    1,
                    out,
                )
            })?;

            let value = output.as_ptr();
            let mut is_tensor = 0;
            api.check("IsTensor", (api.is_tensor)(value, &mut is_tensor))?;
            if is_tensor == 0 {
                return Err("expected a dense output tensor".into());
            }
            let shape_info = api.take("GetTensorTypeAndShape", api.release_shape, |out| {
                (api.get_shape)(value, out)
            })?;
            let info = shape_info.as_ptr();
            let mut element_type = 0;
            api.check(
                "GetTensorElementType",
                (api.get_element_type)(info, &mut element_type),
            )?;
            let mut rank = 0;
            api.check("GetDimensionsCount", (api.get_rank)(info, &mut rank))?;
            let expected = [1, len, self.dimensions];
            if element_type != FLOAT32 || rank != expected.len() {
                return Err(format!(
                    "expected float32 rank-3 output, got element type {element_type}, rank {rank}"
                ));
            }
            let mut actual = [0; 3];
            api.check(
                "GetDimensions",
                (api.get_dimensions)(info, actual.as_mut_ptr(), actual.len()),
            )?;
            if actual != expected {
                return Err(format!(
                    "expected output shape {expected:?}, got {actual:?}"
                ));
            }

            let mut data = ptr::null_mut();
            api.check(
                "GetTensorMutableData",
                (api.get_tensor_data)(value, &mut data),
            )?;
            let data = data.cast::<f32>();
            if data.is_null() || !data.is_aligned() {
                return Err("ONNX Runtime returned an invalid output buffer".into());
            }
            // The validated dense CPU tensor owns count contiguous f32 elements.
            Ok(slice::from_raw_parts(data, count).to_vec())
        }
    }
}
