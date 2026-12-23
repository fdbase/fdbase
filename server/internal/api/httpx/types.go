package httpx

// IDPathInput is a reusable Huma path parameter struct for `{id}` routes.
type IDPathInput struct {
	ID string `path:"id"`
}

// DeletedOutput is a reusable Huma response body for DELETE routes.
type DeletedOutput struct {
	Body struct {
		Deleted string `json:"deleted"`
	}
}
