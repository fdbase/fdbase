package bootstrap

import "github.com/realchendahuang/fdbase/server/internal/compose/cordisbridge"

var (
	ErrKernelUnauthorized   = cordisbridge.ErrKernelUnauthorized
	ErrKernelForbidden      = cordisbridge.ErrKernelForbidden
	newProdKernelFacade     = cordisbridge.NewProdKernelFacade
	newWorkerPoolJobBackend = cordisbridge.NewWorkerPoolJobBackend
)
