package tree_sitter_json

// #cgo CFLAGS: -std=c17
// #include "../../src/parser.c"
import "C"

import "unsafe"

func Language() unsafe.Pointer {
	return unsafe.Pointer(C.tree_sitter_json())
}
