# Native bindings quickstart

This guide builds Zorv's native C++ library and uses it from the Python `ctypes` and Go `cgo` bindings on Linux.

## Prerequisites

Install a C++20 compiler, Python 3, and Go 1.22 or newer. The Go binding uses cgo, so it also needs a working C compiler (the `gcc` package provides one on Debian/Ubuntu).

On Debian or Ubuntu:

```sh
sudo apt-get update
sudo apt-get install -y g++ python3 golang-go
```

Check that the tools are available:

```sh
g++ --version
python3 --version
go version
```

Run the commands below from the repository root unless a step says otherwise.

## 1. Build the shared library

Build the native library once:

```sh
./bindings/build_lib.sh
```

The script compiles the C++20 engine and writes `bindings/lib/libzorv.so`. The Python and Go wrappers both load this library, so rebuild it after changing the native engine or bindings' C interface.

## 2. Try the Python binding

The wrapper is in `bindings/python`. It finds `bindings/lib/libzorv.so` by default. Set `PYTHONPATH` so Python can import the wrapper:

```sh
PYTHONPATH=bindings/python python3 - <<'PY'
from zorv import ZorvDoc

with ZorvDoc(client_id=1) as doc:
    doc.insert(0, "Hello, Zorv!")
    print(doc.get_text())
PY
```

Expected output:

```text
Hello, Zorv!
```

The context manager closes the native document when the `with` block ends. To load the library from a different location, set `ZORV_LIB_PATH` to its full path.

## 3. Try the Go binding

The Go module is in `bindings/go`. Create a small example file there:

```sh
mkdir -p bindings/go/cmd/hello
cat > bindings/go/cmd/hello/main.go <<'GO'
package main

import (
	"fmt"

	zorv "github.com/ishaan-006/zorv-go"
)

func main() {
	doc := zorv.NewDoc(1)
	defer doc.Close()

	doc.Insert(0, "Hello, Zorv!")
	fmt.Println(doc.Text())
}
GO
```

Run it from the Go module directory:

```sh
cd bindings/go
go run ./cmd/hello
```

Expected output:

```text
Hello, Zorv!
```

The Go binding links to `bindings/lib/libzorv.so` through cgo. Build the library from the repository root first. `defer doc.Close()` releases the native document before the program exits.

## 4. Run the binding checks

From the repository root, run the Python convergence test:

```sh
python3 bindings/python/test_convergence.py
```

Run the Go tests from the Go module directory:

```sh
cd bindings/go
go test -race -v ./...
```

The Go test command enables the race detector. Both checks need the shared library built in step 1.

## Troubleshooting

- **Python reports it cannot load `libzorv.so`:** run `./bindings/build_lib.sh` from the repository root and check that `bindings/lib/libzorv.so` exists. If you placed it elsewhere, set `ZORV_LIB_PATH` to that file.
- **Go reports a cgo or C compiler error:** install and verify a C compiler such as `gcc`, then rerun `go test` or `go run`.
- **The library build fails:** confirm that `g++` (or a compatible compiler selected with `CXX`) supports C++20, and rerun the build script from the repository root.
