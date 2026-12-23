//go:build !unix

package main

import "os/exec"

func dropPrivileges(_ *exec.Cmd, _, _ uint32) {}
func chownForFDBased(_ string, _, _ int)      {}
func chownRootOnly(_ string)                  {}
