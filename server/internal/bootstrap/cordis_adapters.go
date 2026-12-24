package bootstrap

import "github.com/fdbase/fdbase/server/internal/compose/cordisbridge"

var (
	ErrKernelUnauthorized   = cordisbridge.ErrKernelUnauthorized
	ErrKernelForbidden      = cordisbridge.ErrKernelForbidden
	newProdKernelFacade     = cordisbridge.NewProdKernelFacade
	newWorkerPoolJobBackend = cordisbridge.NewWorkerPoolJobBackend
)
