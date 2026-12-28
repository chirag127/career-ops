package screens

import (
	"testing"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/santifer/career-ops/dashboard/internal/model"
	"github.com/santifer/career-ops/dashboard/internal/theme"
)

func TestDiscardCustomReasonDeletesWholeRune(t *testing.T) {
	for _, key := range []struct {
		name   string
		typeID tea.KeyType
	}{
		{name: "backspace", typeID: tea.KeyBackspace},
		{name: "ctrl+h", typeID: tea.KeyCtrlH},
	} {
		for _, tc := range []struct {
			name  string
			input string
			want  string
		}{
			{name: "accent", input: "café", want: "caf"},
			{name: "emoji", input: "café🙂", want: "café"},
			{name: "only emoji", input: "🙂", want: "other"},
			{name: "empty", input: "", want: "other"},
		} {
			t.Run(key.name+"/"+tc.name, func(t *testing.T) {
				app := model.CareerApplication{Company: "Acme", Role: "Engineer", Status: "Evaluated"}
				m := NewPipelineModel(theme.NewTheme("catppuccin-mocha"), []model.CareerApplication{app}, model.PipelineMetrics{Total: 1}, "..", 120, 40)
				m, _ = m.Update(pipelineStartDiscardPickerMsg{app: app, newStatus: "Discarded"})
				m.discardCursor = len(m.discardOptions) - 1
				m, _ = m.Update(tea.KeyMsg{Type: tea.KeyEnter})
				m, _ = m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(tc.input)})
				m, _ = m.Update(tea.KeyMsg{Type: key.typeID})
				_, cmd := m.Update(tea.KeyMsg{Type: tea.KeyEnter})
				if cmd == nil {
					t.Fatal("expected edited discard reason to be committed")
				}
				msg := cmd()
				update, ok := msg.(PipelineUpdateStatusAndNotesMsg)
				if !ok {
					t.Fatalf("command returned %T, want PipelineUpdateStatusAndNotesMsg", msg)
				}
				if want := "DISCARD: " + tc.want; update.NotesAppend != want {
					t.Fatalf("committed notes = %q, want %q", update.NotesAppend, want)
				}
			})
		}
	}
}
