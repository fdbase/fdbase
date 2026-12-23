package bridge

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func init() {
	RegisterCardDialect(DialectFeishu, renderFeishuCard)
	RegisterCardDialect(DialectWeCom, renderWeComCard)
}

func renderFeishuCard(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	elements := make([]map[string]any, 0, len(card.Sections)*2+2)
	if strings.TrimSpace(card.Summary) != "" {
		elements = append(elements, map[string]any{"tag": "markdown", "content": card.Summary})
	}
	for _, sec := range card.Sections {
		var secLines []string
		if h := strings.TrimSpace(sec.Heading); h != "" {
			secLines = append(secLines, "**"+h+"**")
		}
		if md := strings.TrimSpace(sec.Markdown); md != "" && md != strings.TrimSpace(card.Summary) {
			secLines = append(secLines, md)
		}
		for _, k := range sortedKeys(sec.Fields) {
			secLines = append(secLines, fmt.Sprintf("- **%s**: %s", k, sec.Fields[k]))
		}
		if len(secLines) > 0 {
			elements = append(elements, map[string]any{"tag": "markdown", "content": strings.Join(secLines, "\n")})
		}
	}
	if len(card.Actions) > 0 {
		btns := make([]map[string]any, 0, len(card.Actions))
		for _, act := range card.Actions {
			btnType := "default"
			if act.Style == "primary" || act.Style == "danger" {
				btnType = act.Style
			}
			btns = append(btns, map[string]any{
				"tag":  "button",
				"type": btnType,
				"text": map[string]any{"tag": "plain_text", "content": act.Label},
				"value": map[string]any{
					"card_id":        card.CardID,
					"action_id":      act.ID,
					"callback_token": act.CallbackToken,
				},
			})
		}
		elements = append(elements, map[string]any{"tag": "action", "actions": btns})
	}
	if pwaURL != "" {
		elements = append(elements, map[string]any{
			"tag":     "markdown",
			"content": fmt.Sprintf("[Open in FDBase PWA](%s)", pwaURL),
		})
	}
	template := "blue"
	if len(card.Actions) == 0 {
		template = "grey"
	}
	raw, err := json.Marshal(map[string]any{
		"schema": "2.0",
		"config": map[string]any{"wide_screen_mode": true, "update_multi": true},
		"header": map[string]any{
			"template": template,
			"title":    map[string]any{"tag": "plain_text", "content": card.Title},
		},
		"body": map[string]any{"elements": elements},
	})
	if err != nil {
		return nil, fmt.Errorf("bridge: marshal feishu card: %w", err)
	}
	return raw, nil
}

func renderWeComCard(card *extsdk.AbstractCardIR, pwaURL string) (json.RawMessage, error) {
	horiz := make([]map[string]any, 0)
	for _, sec := range card.Sections {
		for _, k := range sortedKeys(sec.Fields) {
			horiz = append(horiz, map[string]any{"keyname": k, "value": sec.Fields[k]})
		}
	}
	buttons := make([]map[string]any, 0, len(card.Actions))
	for _, act := range card.Actions {
		style := 2
		switch act.Style {
		case "primary":
			style = 1
		case "danger":
			style = 3
		}
		buttons = append(buttons, map[string]any{"text": act.Label, "style": style, "key": act.CallbackToken})
	}
	templateCard := map[string]any{
		"card_type":               "button_interaction",
		"task_id":                 card.CardID,
		"main_title":              map[string]any{"title": card.Title, "desc": card.Summary},
		"horizontal_content_list": horiz,
		"button_list":             buttons,
	}
	if pwaURL != "" {
		templateCard["card_action"] = map[string]any{"type": 1, "url": pwaURL}
	}
	raw, err := json.Marshal(map[string]any{"msgtype": "template_card", "template_card": templateCard})
	if err != nil {
		return nil, fmt.Errorf("bridge: marshal wecom template_card: %w", err)
	}
	return raw, nil
}
