package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

const unsetSetting = "UNSET"
const updatesPollInterval = 80 * time.Millisecond

var spinnerFrames = []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"}

const (
	brandOrange = "#FF5C27"
	brandDim    = "#B84A1E"
	textColor   = "#F3EFEA"
	mutedColor  = "#8B8580"
	faintColor  = "#4E4945"
	greenColor  = "#6FD49A"
)

var logo = []string{
	"   ███▄  ▄███",
	"   ████  ████",
	"       ██",
	"▄██▄▄ ▄██▄ ▄▄██▄",
	"▀███▀ ▀██▀ ▀███▀",
	"       ██",
	"   ████  ████",
	"   ███▀  ▀███",
}

type profileState struct {
	Name          string `json:"name"`
	Model         string `json:"model"`
	SubagentModel string `json:"subagentModel"`
	Authenticated bool   `json:"authenticated"`
}

type agentState struct {
	Command     string `json:"command"`
	Name        string `json:"name"`
	Action      string `json:"action"`
	Description string `json:"description"`
	Launch      bool   `json:"launch"`
}

type sessionState struct {
	Key         string `json:"key"`
	Harness     string `json:"harness"`
	HarnessName string `json:"harnessName"`
	Title       string `json:"title"`
	Cwd         string `json:"cwd"`
	UpdatedAt   string `json:"updatedAt"`
	Model       string `json:"model"`
	Portable    bool   `json:"portable"`
}

type sessionHarnessState struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Portable bool   `json:"portable"`
}

type inputState struct {
	Version            string                `json:"version"`
	ActiveProfile      string                `json:"activeProfile"`
	ProfilePath        string                `json:"profilePath"`
	Profiles           []profileState        `json:"profiles"`
	Models             []string              `json:"models"`
	SelectedModel      string                `json:"selectedModel"`
	SubagentModel      string                `json:"subagentModel"`
	GatewayURL         string                `json:"gatewayUrl"`
	SavedGatewayURL    string                `json:"savedGatewayUrl"`
	GatewayOverridden  bool                  `json:"gatewayOverridden"`
	PlatformURL        string                `json:"platformUrl"`
	SavedPlatformURL   string                `json:"savedPlatformUrl"`
	PlatformOverridden bool                  `json:"platformOverridden"`
	ModelError         string                `json:"modelError"`
	ModelSource        string                `json:"modelSource"`
	ModelsLoading      bool                  `json:"modelsLoading"`
	SessionsLoading    bool                  `json:"sessionsLoading"`
	Sessions           []sessionState        `json:"sessions"`
	SessionHarnesses   []sessionHarnessState `json:"sessionHarnesses"`
	Agents             []agentState          `json:"agents"`
	UpdateAvailable    bool                  `json:"updateAvailable"`
	LatestVersion      string                `json:"latestVersion"`
}

type statePatch struct {
	Models          *[]string       `json:"models"`
	ModelError      *string         `json:"modelError"`
	ModelSource     *string         `json:"modelSource"`
	ModelsLoading   *bool           `json:"modelsLoading"`
	Sessions        *[]sessionState `json:"sessions"`
	SessionsLoading *bool           `json:"sessionsLoading"`
	UpdateAvailable *bool           `json:"updateAvailable"`
	LatestVersion   *string         `json:"latestVersion"`
}

type updatesTickMsg struct{}

type outputResult struct {
	Args             []string `json:"args"`
	BaseURL          string   `json:"baseUrl,omitempty"`
	UpdatePrompt     bool     `json:"updatePrompt,omitempty"`
	InstalledVersion string   `json:"installedVersion,omitempty"`
	LatestVersion    string   `json:"latestVersion,omitempty"`
}

type itemKind int

const (
	itemAgent itemKind = iota
	itemCommand
	itemCreateProfile
	itemSetDefaultModel
	itemSetSubagentModel
	itemUpdateBaseURL
	itemSessions
	itemUpdatePlatformURL
	itemSetApiKey
)

type menuItem struct {
	Section     string
	Name        string
	Command     string
	Action      string
	Description string
	Kind        itemKind
	Launch      bool
}

type screen int

const (
	screenMain screen = iota
	screenProfiles
	screenSetDefaultModel
	screenSetSubagentModel
	screenCreateProfile
	screenUpdateBaseURL
	screenSessions
	screenSessionHarnesses
	screenUpdatePlatformURL
	screenSetApiKey
)

type model struct {
	state           inputState
	items           []menuItem
	cursor          int
	profileCursor   int
	modelCursor     int
	subagentCursor  int
	sessionCursor   int
	harnessCursor   int
	selectedSession int
	screen          screen
	profileInput    string
	urlInput        string
	urlCursor       int
	apiKeyInput     string
	inputError      string
	notice          string
	sessionBaseURL  string
	width           int
	height          int
	result          outputResult
	updatesPath     string
	spinnerFrame    int
	lastUpdatesMod  time.Time
}

func newModel(state inputState) model {
	state = normalizeState(state)
	items := make([]menuItem, 0, len(state.Agents)+10)
	items = append(items, menuItem{
		Section: "Sessions", Name: "Coding sessions", Command: "sessions", Action: "Browse",
		Description: "Resume a local coding session in its original harness or continue it in another harness.", Kind: itemSessions,
	})
	for _, agent := range state.Agents {
		items = append(items, menuItem{
			Section:     "Coding agents",
			Name:        agent.Name,
			Command:     agent.Command,
			Action:      agent.Action,
			Description: agent.Description,
			Kind:        itemAgent,
			Launch:      agent.Launch,
		})
	}
	items = append(items,
		menuItem{Section: "Account & configuration", Name: "Sign in", Command: "login", Action: "Authenticate", Description: "Open a one-time login link and save this profile's Subconscious API key.", Kind: itemCommand},
		menuItem{Section: "Account & configuration", Name: "Set API key", Command: "update-key", Action: "Configure", Description: "Paste an API key from the platform dashboard and save it to this profile.", Kind: itemSetApiKey},
		menuItem{Section: "Account & configuration", Name: "Usage", Command: "usage", Action: "Inspect", Description: "Show billing mode, daily allowance, credits, and per-model token usage.", Kind: itemCommand},
		menuItem{Section: "Account & configuration", Name: "Available models", Command: "models", Action: "Inspect", Description: "Fetch and display the live model catalog from the selected gateway.", Kind: itemCommand},
		menuItem{Section: "Account & configuration", Name: "Set default model", Command: "config", Action: "Configure", Description: "Choose and save the default model for the selected profile, or UNSET to follow the live catalog.", Kind: itemSetDefaultModel},
		menuItem{Section: "Account & configuration", Name: "Set subagent model", Command: "config", Action: "Configure", Description: "Choose the model Claude Code uses for subagents, or UNSET to follow the default model.", Kind: itemSetSubagentModel},
		menuItem{Section: "Account & configuration", Name: "Create profile", Command: "config", Action: "Create", Description: "Create an isolated profile with its own gateway, model, and agent settings.", Kind: itemCreateProfile},
		menuItem{Section: "Account & configuration", Name: "Profile settings", Command: "config", Action: "Configure", Description: "View the selected profile, gateway URL, model, and agent settings.", Kind: itemCommand},
		menuItem{Section: "Account & configuration", Name: "Upgrade CLI", Command: "upgrade", Action: "Update", Description: "Check npm and install the latest published Subconscious CLI.", Kind: itemCommand},
		menuItem{Section: "Account & configuration", Name: "Update base URL", Command: "update-url", Action: "Configure", Description: "Validate and save a new gateway base URL without leaving the TUI.", Kind: itemUpdateBaseURL},
		menuItem{Section: "Account & configuration", Name: "Update platform URL", Command: "update-platform-url", Action: "Configure", Description: "Validate and save the platform URL used for login, whoami, and usage.", Kind: itemUpdatePlatformURL},
		menuItem{Section: "Account & configuration", Name: "Give feedback", Command: "feedback", Action: "Send", Description: "Send a message to the Subconscious support team. Your CLI version and environment are included.", Kind: itemCommand},
	)

	profileCursor := indexProfile(state.Profiles, state.ActiveProfile)
	modelCursor := defaultModelIndex(state)
	subagentCursor := subagentModelIndex(state)
	return model{
		state:          state,
		items:          items,
		profileCursor:  profileCursor,
		modelCursor:    modelCursor,
		subagentCursor: subagentCursor,
	}
}

func normalizeState(state inputState) inputState {
	if state.ActiveProfile == "" {
		state.ActiveProfile = "default"
	}
	if len(state.Profiles) == 0 {
		state.Profiles = []profileState{{Name: state.ActiveProfile, Model: state.SelectedModel, SubagentModel: state.SubagentModel}}
	}
	if indexProfile(state.Profiles, state.ActiveProfile) < 0 {
		state.Profiles = append([]profileState{{Name: state.ActiveProfile, Model: state.SelectedModel, SubagentModel: state.SubagentModel}}, state.Profiles...)
	}
	if state.SelectedModel != "" && indexString(state.Models, state.SelectedModel) < 0 {
		state.Models = append([]string{state.SelectedModel}, state.Models...)
	}
	if state.SubagentModel != "" && indexString(state.Models, state.SubagentModel) < 0 {
		state.Models = append(state.Models, state.SubagentModel)
	}
	return state
}

func clampCursor(cursor, length int) int {
	if length <= 0 {
		return 0
	}
	if cursor >= length {
		return length - 1
	}
	if cursor < 0 {
		return 0
	}
	return cursor
}

func applyStatePatch(m model, patch statePatch) model {
	if patch.Models != nil {
		m.state.Models = *patch.Models
	}
	if patch.ModelError != nil {
		m.state.ModelError = *patch.ModelError
	}
	if patch.ModelSource != nil {
		m.state.ModelSource = *patch.ModelSource
	}
	if patch.ModelsLoading != nil {
		m.state.ModelsLoading = *patch.ModelsLoading
	}
	if patch.Sessions != nil {
		m.state.Sessions = *patch.Sessions
	}
	if patch.SessionsLoading != nil {
		m.state.SessionsLoading = *patch.SessionsLoading
	}
	if patch.UpdateAvailable != nil {
		m.state.UpdateAvailable = *patch.UpdateAvailable
	}
	if patch.LatestVersion != nil {
		m.state.LatestVersion = *patch.LatestVersion
	}
	m.state = normalizeState(m.state)
	m.modelCursor = clampCursor(m.modelCursor, len(defaultModelOptions(m.state)))
	m.subagentCursor = clampCursor(m.subagentCursor, len(subagentModelOptions(m.state)))
	m.sessionCursor = clampCursor(m.sessionCursor, len(m.state.Sessions))
	return m
}

func readStatePatch(path string, lastMod *time.Time) (statePatch, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return statePatch{}, false
	}
	if !info.ModTime().After(*lastMod) {
		return statePatch{}, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return statePatch{}, false
	}
	var patch statePatch
	if err := json.Unmarshal(data, &patch); err != nil {
		return statePatch{}, false
	}
	*lastMod = info.ModTime()
	return patch, true
}

func (m model) isLoading() bool {
	return m.state.ModelsLoading || m.state.SessionsLoading
}

func (m model) spinner() string {
	if len(spinnerFrames) == 0 {
		return "·"
	}
	return spinnerFrames[m.spinnerFrame%len(spinnerFrames)]
}

func tickUpdates() tea.Cmd {
	return tea.Tick(updatesPollInterval, func(time.Time) tea.Msg {
		return updatesTickMsg{}
	})
}

func (m model) Init() tea.Cmd {
	if m.updatesPath == "" && !m.isLoading() {
		return nil
	}
	return tickUpdates()
}

func (m model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		return m, nil
	case updatesTickMsg:
		m.spinnerFrame++
		if m.updatesPath != "" {
			if patch, ok := readStatePatch(m.updatesPath, &m.lastUpdatesMod); ok {
				m = applyStatePatch(m, patch)
			}
		}
		var offerCmd tea.Cmd
		m, offerCmd = m.offerUpdate()
		if offerCmd != nil {
			return m, offerCmd
		}
		if m.updatesPath != "" || m.isLoading() {
			return m, tickUpdates()
		}
		return m, nil
	case tea.KeyPressMsg:
		key := msg.String()
		if key == "ctrl+c" {
			return m, tea.Quit
		}
		var next tea.Model
		var cmd tea.Cmd
		switch m.screen {
		case screenProfiles:
			next, cmd = m.updateProfiles(key)
		case screenSetDefaultModel:
			next, cmd = m.updateModels(key)
		case screenSetSubagentModel:
			next, cmd = m.updateSubagentModels(key)
		case screenCreateProfile:
			next, cmd = m.updateCreateProfile(msg)
		case screenUpdateBaseURL:
			next, cmd = m.updateBaseURL(msg)
		case screenSessions:
			next, cmd = m.updateSessions(key)
		case screenSessionHarnesses:
			next, cmd = m.updateSessionHarnesses(key)
		case screenUpdatePlatformURL:
			next, cmd = m.updatePlatformURL(msg)
		case screenSetApiKey:
			next, cmd = m.updateSetApiKey(msg)
		default:
			next, cmd = m.updateMain(key)
		}
		updated := next.(model)
		if cmd == nil {
			var offerCmd tea.Cmd
			updated, offerCmd = updated.offerUpdate()
			if offerCmd != nil {
				cmd = offerCmd
			}
		}
		return updated, cmd
	}
	return m, nil
}

func (m model) offerUpdate() (model, tea.Cmd) {
	if m.screen != screenMain || !m.state.UpdateAvailable {
		return m, nil
	}
	m.result = outputResult{
		UpdatePrompt:     true,
		InstalledVersion: m.state.Version,
		LatestVersion:    m.state.LatestVersion,
	}
	return m, tea.Quit
}

func (m model) updateMain(key string) (tea.Model, tea.Cmd) {
	switch key {
	case "q", "esc":
		return m, tea.Quit
	case "up", "k":
		m.cursor = wrapIndex(m.cursor-1, len(m.items))
	case "down", "j":
		m.cursor = wrapIndex(m.cursor+1, len(m.items))
	case "home", "g":
		m.cursor = 0
	case "end", "G":
		m.cursor = len(m.items) - 1
	case "p":
		m.profileCursor = indexProfile(m.state.Profiles, m.state.ActiveProfile)
		m.screen = screenProfiles
	case "enter":
		item := m.items[m.cursor]
		if item.Kind == itemSessions {
			m.sessionCursor = 0
			m.screen = screenSessions
			return m, nil
		}
		if item.Kind == itemSetDefaultModel {
			if len(m.state.Models) > 0 {
				m.modelCursor = defaultModelIndex(m.state)
				m.screen = screenSetDefaultModel
			}
			return m, nil
		}
		if item.Kind == itemSetSubagentModel {
			m.subagentCursor = subagentModelIndex(m.state)
			m.screen = screenSetSubagentModel
			return m, nil
		}
		if item.Kind == itemCreateProfile {
			m.profileInput = ""
			m.inputError = ""
			m.screen = screenCreateProfile
			return m, nil
		}
		if item.Kind == itemUpdateBaseURL {
			m.urlInput = m.state.SavedGatewayURL
			if m.urlInput == "" {
				m.urlInput = m.state.GatewayURL
			}
			m.urlCursor = utf8.RuneCountInString(m.urlInput)
			m.inputError = ""
			m.screen = screenUpdateBaseURL
			return m, nil
		}
		if item.Kind == itemUpdatePlatformURL {
			m.urlInput = m.state.SavedPlatformURL
			if m.urlInput == "" {
				m.urlInput = m.state.PlatformURL
			}
			m.urlCursor = utf8.RuneCountInString(m.urlInput)
			m.inputError = ""
			m.screen = screenUpdatePlatformURL
			return m, nil
		}
		if item.Kind == itemSetApiKey {
			m.apiKeyInput = ""
			m.inputError = ""
			m.screen = screenSetApiKey
			return m, nil
		}
		m.result.Args = actionArgs(item, m.state.ActiveProfile, m.state.SelectedModel, m.state.SubagentModel)
		m.result.BaseURL = m.sessionBaseURL
		return m, tea.Quit
	}
	return m, nil
}

func (m model) updateSessions(key string) (tea.Model, tea.Cmd) {
	switch key {
	case "q", "esc":
		m.screen = screenMain
	case "up", "k":
		m.sessionCursor = wrapIndex(m.sessionCursor-1, len(m.state.Sessions))
	case "down", "j":
		m.sessionCursor = wrapIndex(m.sessionCursor+1, len(m.state.Sessions))
	case "enter":
		if len(m.state.Sessions) == 0 {
			return m, nil
		}
		m.selectedSession = m.sessionCursor
		m.harnessCursor = 0
		m.screen = screenSessionHarnesses
	}
	return m, nil
}

func (m model) updateSessionHarnesses(key string) (tea.Model, tea.Cmd) {
	options := m.sessionHarnessOptions()
	switch key {
	case "q", "esc":
		m.screen = screenSessions
	case "up", "k":
		m.harnessCursor = wrapIndex(m.harnessCursor-1, len(options))
	case "down", "j":
		m.harnessCursor = wrapIndex(m.harnessCursor+1, len(options))
	case "enter":
		if len(options) == 0 || len(m.state.Sessions) == 0 {
			return m, nil
		}
		session := m.state.Sessions[m.selectedSession]
		selected := options[m.harnessCursor]
		m.result.Args = []string{"-p", m.state.ActiveProfile, "sessions", "resume", session.Key, "--harness", selected.ID}
		m.result.BaseURL = m.sessionBaseURL
		return m, tea.Quit
	}
	return m, nil
}

func (m model) updateProfiles(key string) (tea.Model, tea.Cmd) {
	switch key {
	case "q", "esc", "p":
		m.screen = screenMain
	case "up", "k":
		m.profileCursor = wrapIndex(m.profileCursor-1, len(m.state.Profiles))
	case "down", "j":
		m.profileCursor = wrapIndex(m.profileCursor+1, len(m.state.Profiles))
	case "enter":
		selected := m.state.Profiles[m.profileCursor]
		// Node owns profile loading and authenticated catalog discovery. Reload
		// the complete state before allowing edits to the selected profile.
		m.result.Args = []string{"-p", selected.Name}
		return m, tea.Quit
	}
	return m, nil
}

func (m model) updateModels(key string) (tea.Model, tea.Cmd) {
	options := defaultModelOptions(m.state)
	switch key {
	case "q", "esc":
		m.screen = screenMain
	case "up", "k":
		m.modelCursor = wrapIndex(m.modelCursor-1, len(options))
	case "down", "j":
		m.modelCursor = wrapIndex(m.modelCursor+1, len(options))
	case "enter":
		selected := unsetSetting
		if m.modelCursor > 0 {
			selected = options[m.modelCursor]
		}
		m.result.Args = []string{"-p", m.state.ActiveProfile, "config", "--model", selected}
		return m, tea.Quit
	}
	return m, nil
}

func (m model) updateSubagentModels(key string) (tea.Model, tea.Cmd) {
	options := subagentModelOptions(m.state)
	switch key {
	case "q", "esc":
		m.screen = screenMain
	case "up", "k":
		m.subagentCursor = wrapIndex(m.subagentCursor-1, len(options))
	case "down", "j":
		m.subagentCursor = wrapIndex(m.subagentCursor+1, len(options))
	case "enter":
		selected := unsetSetting
		if m.subagentCursor > 0 {
			selected = options[m.subagentCursor]
		}
		m.result.Args = []string{"-p", m.state.ActiveProfile, "config", "--subagent-model", selected}
		return m, tea.Quit
	}
	return m, nil
}

var profileNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]*$`)

func (m model) updateCreateProfile(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	key := msg.String()
	switch key {
	case "esc":
		m.screen = screenMain
		m.inputError = ""
	case "backspace", "ctrl+h":
		runes := []rune(m.profileInput)
		if len(runes) > 0 {
			m.profileInput = string(runes[:len(runes)-1])
		}
		m.inputError = ""
	case "enter":
		if !profileNamePattern.MatchString(m.profileInput) {
			m.inputError = "Use letters, digits, _ or -; begin with a letter or digit."
			return m, nil
		}
		if indexProfile(m.state.Profiles, m.profileInput) >= 0 {
			m.inputError = "That profile already exists."
			return m, nil
		}
		m.result.Args = []string{"-p", m.profileInput, "config", "create"}
		return m, tea.Quit
	default:
		text := msg.Key().Text
		if text != "" && utf8.RuneCountInString(m.profileInput+text) <= 64 {
			m.profileInput += text
			m.inputError = ""
		}
	}
	return m, nil
}

func (m model) updateBaseURL(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	if handled, next := m.editURLInput(msg); handled {
		return next, nil
	}
	normalized, err := normalizeBaseURL(m.urlInput)
	if err != nil {
		m.inputError = err.Error()
		return m, nil
	}
	if err := updateProfileValue(m.state.ProfilePath, "GATEWAY_URL", normalized); err != nil {
		m.inputError = "Could not save the profile: " + err.Error()
		return m, nil
	}
	m.state.SavedGatewayURL = normalized
	m.state.GatewayURL = normalized
	m.sessionBaseURL = normalized
	m.notice = "Base URL saved to profile " + m.state.ActiveProfile + "."
	if m.state.GatewayOverridden {
		m.notice += " Your shell override still applies on the next run."
	}
	m.screen = screenMain
	m.inputError = ""
	return m, nil
}

func (m model) updateSetApiKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	key := msg.String()
	switch key {
	case "esc":
		m.screen = screenMain
		m.apiKeyInput = ""
		m.inputError = ""
	case "backspace", "ctrl+h":
		runes := []rune(m.apiKeyInput)
		if len(runes) > 0 {
			m.apiKeyInput = string(runes[:len(runes)-1])
		}
		m.inputError = ""
	case "ctrl+u":
		m.apiKeyInput = ""
		m.inputError = ""
	case "enter":
		value := strings.TrimSpace(m.apiKeyInput)
		if value == "" {
			m.inputError = "Paste an API key."
			return m, nil
		}
		m.result.Args = []string{"-p", m.state.ActiveProfile, "update-key", value}
		return m, tea.Quit
	default:
		text := msg.Key().Text
		if text != "" && utf8.RuneCountInString(m.apiKeyInput+text) <= 256 {
			m.apiKeyInput += text
			m.inputError = ""
		}
	}
	return m, nil
}

func (m model) updatePlatformURL(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	if handled, next := m.editURLInput(msg); handled {
		return next, nil
	}
	normalized, err := normalizeBaseURL(m.urlInput)
	if err != nil {
		m.inputError = err.Error()
		return m, nil
	}
	if err := updateProfileValue(m.state.ProfilePath, "PLATFORM_URL", normalized); err != nil {
		m.inputError = "Could not save the profile: " + err.Error()
		return m, nil
	}
	m.state.SavedPlatformURL = normalized
	m.state.PlatformURL = normalized
	m.notice = "Platform URL saved to profile " + m.state.ActiveProfile + "."
	if m.state.PlatformOverridden {
		m.notice += " Your shell override still applies on the next run."
	}
	m.screen = screenMain
	m.inputError = ""
	return m, nil
}

// editURLInput handles every URL-field key except enter. The bool is false only when the caller should save.
func (m model) editURLInput(msg tea.KeyPressMsg) (bool, model) {
	switch msg.String() {
	case "esc":
		m.screen = screenMain
		m.inputError = ""
		return true, m
	case "left", "ctrl+b":
		if m.urlCursor > 0 {
			m.urlCursor--
		}
		return true, m
	case "right", "ctrl+f":
		if m.urlCursor < utf8.RuneCountInString(m.urlInput) {
			m.urlCursor++
		}
		return true, m
	case "home", "ctrl+a":
		m.urlCursor = 0
		return true, m
	case "end", "ctrl+e":
		m.urlCursor = utf8.RuneCountInString(m.urlInput)
		return true, m
	case "backspace", "ctrl+h":
		m.urlInput, m.urlCursor = deleteBeforeCursor(m.urlInput, m.urlCursor)
		m.inputError = ""
		return true, m
	case "delete":
		m.urlInput, m.urlCursor = deleteAtCursor(m.urlInput, m.urlCursor)
		m.inputError = ""
		return true, m
	case "ctrl+u":
		m.urlInput = ""
		m.urlCursor = 0
		m.inputError = ""
		return true, m
	case "enter":
		return false, m
	default:
		text := msg.Key().Text
		if text != "" {
			m.urlInput, m.urlCursor = insertAtCursor(m.urlInput, m.urlCursor, text, 512)
			m.inputError = ""
		}
		return true, m
	}
}

func insertAtCursor(value string, cursor int, text string, limit int) (string, int) {
	runes := []rune(value)
	cursor = clampCursor(cursor, len(runes)+1)
	if cursor > len(runes) {
		cursor = len(runes)
	}
	insert := []rune(text)
	if len(runes)+len(insert) > limit {
		return value, cursor
	}
	next := make([]rune, 0, len(runes)+len(insert))
	next = append(next, runes[:cursor]...)
	next = append(next, insert...)
	next = append(next, runes[cursor:]...)
	return string(next), cursor + len(insert)
}

func deleteBeforeCursor(value string, cursor int) (string, int) {
	runes := []rune(value)
	if cursor > len(runes) {
		cursor = len(runes)
	}
	if cursor <= 0 || len(runes) == 0 {
		return value, 0
	}
	next := append([]rune{}, runes[:cursor-1]...)
	next = append(next, runes[cursor:]...)
	return string(next), cursor - 1
}

func deleteAtCursor(value string, cursor int) (string, int) {
	runes := []rune(value)
	if cursor < 0 {
		cursor = 0
	}
	if cursor >= len(runes) {
		return value, len(runes)
	}
	next := append([]rune{}, runes[:cursor]...)
	next = append(next, runes[cursor+1:]...)
	return string(next), cursor
}

func normalizeBaseURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", errors.New("Enter a valid http:// or https:// URL.")
	}
	if parsed.User != nil {
		return "", errors.New("The URL cannot contain embedded credentials.")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("The URL cannot contain a query string or fragment.")
	}
	return strings.TrimRight(value, "/"), nil
}

// profileSpaceClass matches the whitespace JavaScript recognizes in trim()
// and in the regex \s, which is what the profile loader (parseProfile in
// bin/profiles.js) uses to read definitions. Go's \s only covers
// [\t\n\f\r ], so without this a NBSP-prefixed definition would be
// loader-visible but invisible to the writer.
const profileSpaceClass = `[\s\v\p{Zs}\x{2028}\x{2029}\x{FEFF}]`

var profileAssignmentPattern = regexp.MustCompile(`^(?:export` + profileSpaceClass + `+)?([A-Za-z_][A-Za-z0-9_]*)=`)

// isProfileSpace mirrors JavaScript trim(), which the loader applies to
// every line before matching an assignment.
func isProfileSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', '\u2028', '\u2029', '\ufeff':
		return true
	}
	return unicode.Is(unicode.Zs, r)
}

func updateProfileValue(path, key, value string) error {
	if path == "" {
		return errors.New("profile path is unavailable")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	prefix := key + "="
	found := false
	for index, line := range lines {
		// The loader trims each line before matching, so mirror that here:
		// definitions with leading Unicode whitespace are still definitions.
		assignment := profileAssignmentPattern.FindStringSubmatch(strings.TrimFunc(line, isProfileSpace))
		if len(assignment) > 1 && assignment[1] == key {
			before, _, _ := strings.Cut(line, "=")
			lines[index] = before + "=" + value
			found = true
		}
	}
	if !found {
		if len(lines) == 1 && lines[0] == "" {
			lines = []string{prefix + value}
		} else {
			lines = append(lines, prefix+value)
		}
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

func actionArgs(item menuItem, profile, selectedModel, subagentModel string) []string {
	if item.Kind == itemSetDefaultModel {
		if selectedModel == "" {
			selectedModel = unsetSetting
		}
		return []string{"-p", profile, "config", "--model", selectedModel}
	}
	if item.Kind == itemSetSubagentModel {
		if subagentModel == "" {
			subagentModel = unsetSetting
		}
		return []string{"-p", profile, "config", "--subagent-model", subagentModel}
	}
	if item.Kind == itemCreateProfile {
		return []string{"-p", "<name>", "config", "create"}
	}
	args := []string{"-p", profile, item.Command}
	if item.Kind == itemAgent && item.Launch && selectedModel != "" {
		args = append(args, "--model", selectedModel)
	}
	return args
}

func (m model) View() tea.View {
	width := m.width
	if width < 40 {
		width = 40
	}
	var content string
	if m.screen == screenProfiles {
		content = m.renderPicker("Select profile", profileNames(m.state.Profiles), m.profileCursor, "Profiles keep gateway, model, and agent settings separate.")
	} else if m.screen == screenSetDefaultModel {
		content = m.renderPicker("Set default model", defaultModelOptions(m.state), m.modelCursor, defaultModelPickerDescription(m.state))
	} else if m.screen == screenSetSubagentModel {
		content = m.renderPicker("Set subagent model", subagentModelOptions(m.state), m.subagentCursor, "Choose the model Claude Code uses for subagents. UNSET keeps it in sync with the profile model.")
	} else if m.screen == screenCreateProfile {
		content = m.renderProfileInput()
	} else if m.screen == screenUpdateBaseURL {
		content = m.renderGatewayURLInput()
	} else if m.screen == screenSessions {
		content = m.renderSessions()
	} else if m.screen == screenSessionHarnesses {
		content = m.renderSessionHarnesses()
	} else if m.screen == screenUpdatePlatformURL {
		content = m.renderPlatformURLInput()
	} else if m.screen == screenSetApiKey {
		content = m.renderSetApiKey()
	} else {
		content = m.renderMain(width)
	}

	view := tea.NewView(content)
	view.AltScreen = true
	view.WindowTitle = "Subconscious CLI"
	return view
}

func (m model) renderMain(width int) string {
	header := m.renderHeader(width)
	bodyWidth := max(36, width-4)
	menuWidth := bodyWidth
	if width >= 82 {
		menuWidth = min(38, max(30, bodyWidth/3))
	}
	menu := m.renderMenu(menuWidth)

	var body string
	if width >= 82 {
		detailWidth := max(36, bodyWidth-menuWidth-3)
		detail := m.renderDetail(detailWidth)
		body = lipgloss.JoinHorizontal(lipgloss.Top, menu, "   ", detail)
	} else {
		body = menu + "\n\n" + m.renderDetail(bodyWidth)
	}

	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(
		"↑/↓ navigate   enter select   p switch profile   subc --help   q quit",
	)
	if status := m.loadingFooter(); status != "" {
		footer = status + "\n" + footer
	}
	if m.state.UpdateAvailable {
		footer = lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("CLI update available. Run subc upgrade.") + "\n" + footer
	}
	if m.notice != "" {
		footer = lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("✓ "+m.notice) + "\n" + footer
	}
	return lipgloss.NewStyle().Padding(1, 2).Render(header + "\n\n" + body + "\n\n" + footer)
}

func (m model) loadingFooter() string {
	if !m.isLoading() {
		return ""
	}
	var parts []string
	if m.state.ModelsLoading {
		parts = append(parts, "Fetching catalog...")
	}
	if m.state.SessionsLoading {
		parts = append(parts, "Scanning sessions...")
	}
	return lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(m.spinner() + " " + strings.Join(parts, "  ·  "))
}

func (m model) renderHeader(width int) string {
	orange := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange))
	if width < 66 || m.height < 20 {
		title := orange.Bold(true).Render("✻  Subconscious")
		version := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("CLI v" + m.state.Version)
		return title + "  " + version
	}

	logoBlock := orange.Render(strings.Join(logo, "\n"))
	profile := currentProfile(m.state)
	auth := lipgloss.NewStyle().Foreground(lipgloss.Color(greenColor)).Render("● authenticated")
	if !profile.Authenticated {
		auth = lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("○ sign in required")
	}
	title := orange.Bold(true).Render("Subconscious CLI")
	if m.state.Version != "" {
		title += "  " + lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("v"+m.state.Version)
	}
	info := strings.Join([]string{
		title,
		lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Native terminal control center"),
		"",
		lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Render("Profile  ") + orange.Render(m.state.ActiveProfile) + "  " + auth,
		lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Render("Model    ") + lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(ellipsize(m.headerModelDisplay(), max(20, width-48))),
		lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Render("Subagent ") + lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(ellipsize(subagentModelDisplay(m.state), max(20, width-48))),
	}, "\n")
	return lipgloss.JoinHorizontal(lipgloss.Bottom, logoBlock, "   ", info)
}

func (m model) renderMenu(width int) string {
	var lines []string
	lastSection := ""
	actionWidth := 0
	for _, item := range m.items {
		actionWidth = max(actionWidth, utf8.RuneCountInString(item.Action))
	}
	for index, item := range m.items {
		if item.Section != lastSection {
			if len(lines) > 0 {
				lines = append(lines, "")
			}
			lines = append(lines, lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render(item.Section))
			lastSection = item.Section
		}

		labelWidth := max(12, width-actionWidth-4)
		label := ellipsize(item.Name, labelWidth)
		row := menuRowText(label, item.Action, labelWidth, actionWidth, false)
		if index == m.cursor {
			row = lipgloss.NewStyle().
				Foreground(lipgloss.Color("#111111")).
				Background(lipgloss.Color(brandOrange)).
				Bold(true).
				Width(width).
				Render(menuRowText(label, item.Action, labelWidth, actionWidth, true))
		} else {
			row = lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Width(width).Render(row)
		}
		lines = append(lines, row)
	}
	return strings.Join(lines, "\n")
}

func menuRowText(label, action string, labelWidth, actionWidth int, selected bool) string {
	pointer := "  "
	if selected {
		pointer = "› "
	}
	labelPadding := strings.Repeat(" ", max(0, labelWidth-utf8.RuneCountInString(label)))
	actionPadding := strings.Repeat(" ", max(0, actionWidth-utf8.RuneCountInString(action)))
	return pointer + label + labelPadding + "  " + action + actionPadding
}

func (m model) renderDetail(width int) string {
	item := m.items[m.cursor]
	if item.Kind == itemSessions {
		return m.renderSessionsDetail(width)
	}
	if item.Command == "models" {
		return m.renderModelCatalog(width)
	}
	if item.Kind == itemUpdateBaseURL {
		return m.renderGatewayDetail(width)
	}
	if item.Kind == itemUpdatePlatformURL {
		return m.renderPlatformDetail(width)
	}
	if item.Kind == itemSetApiKey {
		return m.renderSetApiKeyDetail(width)
	}
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render(item.Name)
	action := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render(item.Action)
	description := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText(item.Description, max(24, width-4)))
	command := strings.Join(actionArgs(item, m.state.ActiveProfile, m.state.SelectedModel, m.state.SubagentModel), " ")
	preview := lipgloss.NewStyle().Foreground(lipgloss.Color(brandDim)).Render("$ subc " + command)

	lines := []string{title + "  " + action, "", description, "", preview}
	if item.Kind == itemAgent && item.Launch {
		lines = append(lines, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Model"), ellipsize(defaultModelDisplay(m.state), max(20, width-4)))
	}
	if m.state.GatewayURL != "" {
		lines = append(lines, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Gateway"), ellipsize(m.state.GatewayURL, max(20, width-4)))
	}
	if m.state.PlatformURL != "" {
		lines = append(lines, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Platform"), ellipsize(m.state.PlatformURL, max(20, width-4)))
	}

	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder(), false, false, false, true).
		BorderForeground(lipgloss.Color(faintColor)).
		PaddingLeft(2).
		Width(width).
		Render(strings.Join(lines, "\n"))
}

func (m model) renderSessionsDetail(width int) string {
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render("Coding sessions")
	action := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("Cross-harness resume")
	lines := []string{title + "  " + action, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText("Select a recent session, then reopen it natively or hand its conversation to another coding harness.", max(24, width-4))), ""}
	limit := min(5, len(m.state.Sessions))
	for index := 0; index < limit; index++ {
		session := m.state.Sessions[index]
		lines = append(lines, lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Render(ellipsize(session.Title, max(20, width-4))))
		lines = append(lines, lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("  "+session.HarnessName+" · "+sessionWhen(session.UpdatedAt)))
	}
	if len(m.state.Sessions) == 0 {
		empty := "No supported local sessions found."
		if m.state.SessionsLoading {
			empty = m.spinner() + " Scanning local sessions..."
		}
		lines = append(lines, lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(empty))
	}
	return lipgloss.NewStyle().Border(lipgloss.NormalBorder(), false, false, false, true).BorderForeground(lipgloss.Color(faintColor)).PaddingLeft(2).Width(width).Render(strings.Join(lines, "\n"))
}

func (m model) renderSessions() string {
	width := min(max(58, m.width-8), 100)
	rows := []string{}
	visible := max(5, m.height-13)
	visible = min(visible, len(m.state.Sessions))
	start := max(0, m.sessionCursor-visible/2)
	if start+visible > len(m.state.Sessions) {
		start = max(0, len(m.state.Sessions)-visible)
	}
	end := min(len(m.state.Sessions), start+visible)
	innerWidth := width - 6
	metaWidth := min(24, max(16, innerWidth/3))
	labelWidth := max(16, innerWidth-metaWidth-4)
	for index := start; index < end; index++ {
		session := m.state.Sessions[index]
		label := ellipsize(session.Title, labelWidth)
		meta := ellipsize(session.HarnessName+" · "+sessionWhen(session.UpdatedAt), metaWidth)
		row := fmt.Sprintf("  %-*s  %-*s", labelWidth, label, metaWidth, meta)
		if index == m.sessionCursor {
			row = lipgloss.NewStyle().Foreground(lipgloss.Color("#111111")).Background(lipgloss.Color(brandOrange)).Bold(true).Width(innerWidth).Render("› " + strings.TrimPrefix(row, "  "))
		} else {
			row = lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Width(innerWidth).Render(row)
		}
		rows = append(rows, row)
	}
	if len(rows) == 0 {
		empty := "No Claude Code, Codex, OpenCode, or Pi sessions found."
		if m.state.SessionsLoading {
			empty = m.spinner() + " Scanning local sessions..."
		}
		rows = append(rows, lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(empty))
	}
	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  Coding sessions")
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText("Choose a local session to resume. Conversation text stays hidden until you choose a destination harness.", width-4))
	if len(m.state.Sessions) > 0 {
		selected := m.state.Sessions[m.sessionCursor]
		details := selected.HarnessName
		if selected.Model != "" {
			details += " · " + selected.Model
		}
		if selected.Cwd != "" {
			details += "\n" + ellipsize(selected.Cwd, width-4)
		}
		if !selected.Portable {
			details += "\nNative resume only; no local transcript was found for handoff."
		}
		copy += "\n\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Render(details)
	}
	if len(m.state.Sessions) > visible {
		copy += "\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(fmt.Sprintf("Showing %d–%d of %d", start+1, end, len(m.state.Sessions)))
	}
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("↑/↓ navigate   enter select   esc back")
	panel := lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(lipgloss.Color(brandOrange)).Padding(1, 2).Width(width).Render(heading + "\n" + copy + "\n\n" + strings.Join(rows, "\n") + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func (m model) sessionHarnessOptions() []sessionHarnessState {
	if len(m.state.Sessions) == 0 {
		return nil
	}
	source := m.state.Sessions[m.selectedSession].Harness
	portableSource := m.state.Sessions[m.selectedSession].Portable
	options := []sessionHarnessState{}
	for _, harness := range m.state.SessionHarnesses {
		if harness.ID == source {
			options = append([]sessionHarnessState{harness}, options...)
		} else if portableSource && harness.Portable {
			options = append(options, harness)
		}
	}
	return options
}

func (m model) renderSessionHarnesses() string {
	if len(m.state.Sessions) == 0 {
		return m.renderSessions()
	}
	session := m.state.Sessions[m.selectedSession]
	options := m.sessionHarnessOptions()
	labels := make([]string, 0, len(options))
	for _, harness := range options {
		verb := "Continue in"
		if harness.ID == session.Harness {
			verb = "Resume natively in"
		}
		labels = append(labels, verb+" "+harness.Name)
	}
	description := "From " + session.HarnessName + " · " + sessionWhen(session.UpdatedAt)
	if session.Cwd != "" {
		description += "\n" + session.Cwd
	}
	return m.renderPicker("Resume: "+ellipsize(session.Title, 48), labels, m.harnessCursor, description)
}

func sessionWhen(value string) string {
	if len(value) >= 16 {
		return strings.Replace(value[:16], "T", " ", 1)
	}
	return value
}

func (m model) renderGatewayDetail(width int) string {
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render("Update base URL")
	action := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("Inline editor")
	lines := []string{
		title + "  " + action,
		"",
		lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText("Press Enter to edit and save the active profile's gateway without leaving the TUI.", max(24, width-4))),
		"",
		lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Current base URL"),
		ellipsize(m.state.GatewayURL, max(20, width-4)),
	}
	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder(), false, false, false, true).
		BorderForeground(lipgloss.Color(faintColor)).
		PaddingLeft(2).
		Width(width).
		Render(strings.Join(lines, "\n"))
}

func (m model) renderPlatformDetail(width int) string {
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render("Update platform URL")
	action := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("Inline editor")
	lines := []string{
		title + "  " + action,
		"",
		lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText("Press Enter to edit and save the active profile's platform URL without leaving the TUI.", max(24, width-4))),
		"",
		lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Current platform URL"),
		ellipsize(m.state.PlatformURL, max(20, width-4)),
	}
	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder(), false, false, false, true).
		BorderForeground(lipgloss.Color(faintColor)).
		PaddingLeft(2).
		Width(width).
		Render(strings.Join(lines, "\n"))
}

func (m model) renderModelCatalog(width int) string {
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render("Available models")
	statusLabel := catalogStatusLabel(m.state.ModelSource, m.state.ModelError, m.state.ModelsLoading)
	if m.state.ModelsLoading {
		statusLabel = m.spinner() + " " + statusLabel
	}
	statusColor := brandOrange
	if m.state.ModelSource == "packaged" || (m.state.ModelSource == "" && m.state.ModelError != "") {
		statusColor = mutedColor
	}
	status := lipgloss.NewStyle().Foreground(lipgloss.Color(statusColor)).Render(statusLabel)

	lines := []string{title + "  " + status, ""}
	for _, modelID := range m.state.Models {
		marker := "  "
		label := ellipsize(modelID, max(20, width-9))
		if modelID == catalogDefaultModel(m.state) {
			marker = lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("● ")
			label += lipgloss.NewStyle().Foreground(lipgloss.Color(brandDim)).Render("  default")
		} else {
			marker = lipgloss.NewStyle().Foreground(lipgloss.Color(faintColor)).Render("○ ")
		}
		lines = append(lines, marker+label)
	}
	if len(m.state.Models) == 0 {
		lines = append(lines, lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("No models returned by the gateway."))
	}
	if m.state.ModelError != "" {
		lines = append(lines, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText(m.state.ModelError, max(24, width-4))))
	}
	if m.state.GatewayURL != "" {
		lines = append(lines, "", lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("Gateway"), ellipsize(m.state.GatewayURL, max(20, width-4)))
	}

	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder(), false, false, false, true).
		BorderForeground(lipgloss.Color(faintColor)).
		PaddingLeft(2).
		Width(width).
		Render(strings.Join(lines, "\n"))
}

func (m model) renderPicker(title string, items []string, cursor int, description string) string {
	width := min(max(42, m.width-8), 76)
	if len(items) == 0 {
		items = []string{"No options available"}
		cursor = 0
	}
	var rows []string
	for index, item := range items {
		label := ellipsize(item, width-6)
		if index == cursor {
			rows = append(rows, lipgloss.NewStyle().Foreground(lipgloss.Color("#111111")).Background(lipgloss.Color(brandOrange)).Bold(true).Width(width-4).Render("› "+label))
		} else {
			rows = append(rows, lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Width(width-4).Render("  "+label))
		}
	}

	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  " + title)
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText(description, width-4))
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("↑/↓ navigate   enter select   esc back")
	panel := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(brandOrange)).
		Padding(1, 2).
		Width(width).
		Render(heading + "\n" + copy + "\n\n" + strings.Join(rows, "\n") + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func (m model) renderProfileInput() string {
	width := min(max(46, m.width-8), 72)
	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  Create profile")
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(
		wrapText("Profiles keep credentials, gateway, model, and agent settings isolated.", width-4),
	)
	value := m.profileInput
	if value == "" {
		value = lipgloss.NewStyle().Foreground(lipgloss.Color(faintColor)).Render("profile-name")
	}
	field := lipgloss.NewStyle().
		Foreground(lipgloss.Color(textColor)).
		Border(lipgloss.NormalBorder(), false, false, true, false).
		BorderForeground(lipgloss.Color(brandOrange)).
		Width(width - 10).
		Render(value + "▌")
	errorLine := ""
	if m.inputError != "" {
		errorLine = "\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render(wrapText(m.inputError, width-4))
	}
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("type a name   enter create   esc cancel")
	panel := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(brandOrange)).
		Padding(1, 2).
		Width(width).
		Render(heading + "\n" + copy + "\n\n" + field + errorLine + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func (m model) renderSetApiKeyDetail(width int) string {
	title := lipgloss.NewStyle().Foreground(lipgloss.Color(textColor)).Bold(true).Render("Set API key")
	action := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render("Configure")
	description := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(wrapText("Paste a key from the platform API keys page. The key is saved with subc update-key and is not shown in this preview.", max(24, width-4)))
	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder(), false, false, false, true).
		BorderForeground(lipgloss.Color(faintColor)).
		PaddingLeft(2).
		Width(width).
		Render(title + "  " + action + "\n\n" + description)
}

func (m model) renderSetApiKey() string {
	width := min(max(50, m.width-8), 78)
	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  Set API key")
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(
		wrapText("Paste the API key for profile "+m.state.ActiveProfile+".", width-8),
	)
	masked := strings.Repeat("•", utf8.RuneCountInString(m.apiKeyInput))
	if masked == "" {
		masked = lipgloss.NewStyle().Foreground(lipgloss.Color(faintColor)).Render("sk-...")
	}
	field := lipgloss.NewStyle().
		Foreground(lipgloss.Color(textColor)).
		Border(lipgloss.NormalBorder(), false, false, true, false).
		BorderForeground(lipgloss.Color(brandOrange)).
		Width(width - 12).
		Render(ellipsize(masked, width-14) + "▌")
	errorLine := ""
	if m.inputError != "" {
		errorLine = "\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render(wrapText(m.inputError, width-8))
	}
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("ctrl+u clear   enter save   esc cancel")
	panel := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(brandOrange)).
		Padding(1, 2).
		Width(width).
		Render(heading + "\n" + copy + "\n\n" + field + errorLine + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func (m model) renderGatewayURLInput() string {
	width := min(max(50, m.width-8), 78)
	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  Update base URL")
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(
		wrapText("Save the gateway URL directly to profile "+m.state.ActiveProfile+".", width-8),
	)
	value := renderEditableValue(m.urlInput, m.urlCursor, width-14, "https://api.subconscious.dev")
	field := lipgloss.NewStyle().
		Foreground(lipgloss.Color(textColor)).
		Border(lipgloss.NormalBorder(), false, false, true, false).
		BorderForeground(lipgloss.Color(brandOrange)).
		Width(width - 12).
		Render(value)
	errorLine := ""
	if m.inputError != "" {
		errorLine = "\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render(wrapText(m.inputError, width-8))
	}
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("←/→ move   ctrl+u clear   enter save   esc cancel")
	panel := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(brandOrange)).
		Padding(1, 2).
		Width(width).
		Render(heading + "\n" + copy + "\n\n" + field + errorLine + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func (m model) renderPlatformURLInput() string {
	width := min(max(50, m.width-8), 78)
	heading := lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Bold(true).Render("✻  Update platform URL")
	copy := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render(
		wrapText("Save the platform URL directly to profile "+m.state.ActiveProfile+".", width-8),
	)
	value := renderEditableValue(m.urlInput, m.urlCursor, width-14, "https://platform.subconscious.dev")
	field := lipgloss.NewStyle().
		Foreground(lipgloss.Color(textColor)).
		Border(lipgloss.NormalBorder(), false, false, true, false).
		BorderForeground(lipgloss.Color(brandOrange)).
		Width(width - 12).
		Render(value)
	errorLine := ""
	if m.inputError != "" {
		errorLine = "\n" + lipgloss.NewStyle().Foreground(lipgloss.Color(brandOrange)).Render(wrapText(m.inputError, width-8))
	}
	footer := lipgloss.NewStyle().Foreground(lipgloss.Color(mutedColor)).Render("←/→ move   ctrl+u clear   enter save   esc cancel")
	panel := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color(brandOrange)).
		Padding(1, 2).
		Width(width).
		Render(heading + "\n" + copy + "\n\n" + field + errorLine + "\n\n" + footer)
	return lipgloss.Place(max(width+4, m.width), max(12, m.height), lipgloss.Center, lipgloss.Center, panel)
}

func renderEditableValue(value string, cursor int, width int, placeholder string) string {
	if value == "" {
		hint := lipgloss.NewStyle().Foreground(lipgloss.Color(faintColor)).Render(ellipsize(placeholder, max(1, width-1)))
		return "▌" + hint
	}
	runes := []rune(value)
	cursor = clampCursor(cursor, len(runes)+1)
	if width <= 1 {
		return "▌"
	}
	visible := width - 1
	start := 0
	if len(runes) > visible {
		after := visible / 3
		start = cursor - (visible - after)
		if start < 0 {
			start = 0
		}
		if start > len(runes)-visible {
			start = len(runes) - visible
		}
	}
	end := start + visible
	if end > len(runes) {
		end = len(runes)
	}
	if cursor < start {
		cursor = start
	}
	if cursor > end {
		cursor = end
	}
	return string(runes[start:cursor]) + "▌" + string(runes[cursor:end])
}

func currentProfile(state inputState) profileState {
	index := indexProfile(state.Profiles, state.ActiveProfile)
	if index >= 0 {
		return state.Profiles[index]
	}
	return profileState{Name: state.ActiveProfile, Model: state.SelectedModel, SubagentModel: state.SubagentModel}
}

func defaultModelOptions(state inputState) []string {
	return append([]string{unsetSetting}, state.Models...)
}

func defaultModelIndex(state inputState) int {
	if state.SelectedModel == "" {
		return 0
	}
	index := indexString(state.Models, state.SelectedModel)
	if index < 0 {
		return 0
	}
	return index + 1
}

func catalogDefaultModel(state inputState) string {
	if state.SelectedModel != "" {
		return state.SelectedModel
	}
	if len(state.Models) > 0 {
		return state.Models[0]
	}
	return ""
}

func defaultModelDisplay(state inputState) string {
	if state.SelectedModel != "" {
		return state.SelectedModel
	}
	if state.ModelsLoading {
		return "Fetching catalog..."
	}
	if len(state.Models) > 0 {
		return state.Models[0] + " (" + unsetSetting + ")"
	}
	return unsetSetting
}

func (m model) headerModelDisplay() string {
	label := defaultModelDisplay(m.state)
	if m.state.ModelsLoading {
		return m.spinner() + " " + label
	}
	return label
}

func subagentModelOptions(state inputState) []string {
	return append([]string{unsetSetting}, state.Models...)
}

func subagentModelIndex(state inputState) int {
	if state.SubagentModel == "" {
		return 0
	}
	index := indexString(state.Models, state.SubagentModel)
	if index < 0 {
		return 0
	}
	return index + 1
}

func subagentModelDisplay(state inputState) string {
	if state.SubagentModel != "" {
		return state.SubagentModel
	}
	return unsetSetting
}

func profileNames(profiles []profileState) []string {
	names := make([]string, 0, len(profiles))
	for _, profile := range profiles {
		names = append(names, profile.Name)
	}
	return names
}

func indexProfile(profiles []profileState, name string) int {
	for index, profile := range profiles {
		if profile.Name == name {
			return index
		}
	}
	return -1
}

func indexString(values []string, value string) int {
	for index, candidate := range values {
		if candidate == value {
			return index
		}
	}
	return -1
}

func wrapIndex(index, length int) int {
	if length <= 0 {
		return 0
	}
	if index < 0 {
		return length - 1
	}
	if index >= length {
		return 0
	}
	return index
}

func ellipsize(value string, width int) string {
	if width <= 0 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= width {
		return value
	}
	if width == 1 {
		return "…"
	}
	return string(runes[:width-1]) + "…"
}

func wrapText(value string, width int) string {
	if width <= 0 {
		return value
	}
	words := strings.Fields(value)
	if len(words) == 0 {
		return ""
	}
	var lines []string
	line := words[0]
	for _, word := range words[1:] {
		if utf8.RuneCountInString(line)+1+utf8.RuneCountInString(word) <= width {
			line += " " + word
			continue
		}
		lines = append(lines, line)
		line = word
	}
	return strings.Join(append(lines, line), "\n")
}

func catalogStatusLabel(source, modelError string, modelsLoading bool) string {
	if modelsLoading {
		return "Fetching catalog..."
	}
	switch source {
	case "available":
		return "Provisioned models"
	case "public":
		return "Public catalog"
	case "packaged":
		return "Packaged defaults"
	default:
		if modelError != "" {
			return "Packaged defaults"
		}
		return "Live catalog"
	}
}

func defaultModelPickerDescription(state inputState) string {
	switch state.ModelSource {
	case "packaged":
		return "Live catalog unavailable; packaged models are shown."
	case "public":
		return "Provisioned catalog unavailable; public models are shown."
	default:
		if state.ModelSource == "" && state.ModelError != "" {
			return "Live catalog unavailable; packaged models are shown."
		}
		return "This model will be saved as the default for the selected profile. UNSET follows the first live catalog model."
	}
}

func readState(path string) (inputState, error) {
	if path == "" {
		return inputState{}, errors.New("--state is required")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return inputState{}, err
	}
	var state inputState
	if err := json.Unmarshal(data, &state); err != nil {
		return inputState{}, err
	}
	if len(state.Agents) == 0 {
		return inputState{}, errors.New("state contains no coding agents")
	}
	return state, nil
}

func writeResult(path string, result outputResult) error {
	if path == "" || (len(result.Args) == 0 && !result.UpdatePrompt) {
		return nil
	}
	data, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

func run() error {
	statePath := flag.String("state", "", "path to TUI input state JSON")
	resultPath := flag.String("result", "", "path to write the selected command JSON")
	updatesPath := flag.String("updates", "", "path to streamed TUI state patches")
	flag.Parse()

	state, err := readState(*statePath)
	if err != nil {
		return err
	}
	app := newModel(state)
	app.updatesPath = *updatesPath
	final, err := tea.NewProgram(app).Run()
	if err != nil {
		return err
	}
	selected, ok := final.(model)
	if !ok {
		return errors.New("unexpected terminal model result")
	}
	return writeResult(*resultPath, selected.result)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "subc tui:", err)
		os.Exit(1)
	}
}
