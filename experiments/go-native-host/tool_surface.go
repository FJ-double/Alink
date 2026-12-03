package main

import "slices"

type rootListing struct {
	Roots       []string    `json:"roots"`
	Permissions *[]rootRule `json:"permissions,omitempty"`
}

// Project the effective configuration for tool discovery.
func listHostRoots(cfg hostConfig) (rootListing, error) {
	listing := rootListing{Roots: make([]string, 0, len(cfg.Workspaces.Roots))}
	for _, configured := range cfg.Workspaces.Roots {
		path, err := absoluteRoot(configured)
		if err != nil {
			return rootListing{}, err
		}
		listing.Roots = append(listing.Roots, path)
	}
	if cfg.Workspaces.Rules != nil {
		rules := make([]rootRule, 0, len(cfg.Workspaces.Rules))
		for _, rule := range cfg.Workspaces.Rules {
			path, err := absoluteRoot(rule.Path)
			if err != nil {
				return rootListing{}, err
			}
			rule.Path = path
			if rule.Read == nil {
				read := true
				rule.Read = &read
			}
			rules = append(rules, rule)
		}
		listing.Permissions = &rules
	}
	return listing, nil
}

var readTools = []string{"list_directory", "list_roots", "read", "search"}

func visibleHostTools(cfg hostConfig, grants, supported []string) []string {
	visible := make([]string, 0, len(supported))
	for _, name := range supported {
		if slices.Contains(grants, name) && (cfg.Tools.Allowed == nil || slices.Contains(cfg.Tools.Allowed, name)) {
			visible = append(visible, name)
		}
	}
	return visible
}
