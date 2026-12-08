package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var sheetActionUUID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type tresSheetAction struct {
	RequestID string                `json:"requestId"`
	ID        string                `json:"id"`
	Name      string                `json:"name"`
	Form      *TresDiasRegistration `json:"form"`
}

func handleTresSheetAction(ctx context.Context, w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, kind, operation string) {
	if kind != "tres" || (operation != "create" && operation != "delete") {
		writeJSON(w, 400, map[string]string{"message": "Неизвестное действие"})
		return
	}
	var request tresSheetAction
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil || !sheetActionUUID.MatchString(request.RequestID) {
		writeJSON(w, 400, map[string]string{"message": "Некорректный запрос"})
		return
	}
	id, status, err := applyTresSheetAction(ctx, pool, operation, request)
	if err != nil {
		message := "Не удалось выполнить действие. Скрипт повторит операцию."
		if status < 500 {
			message = err.Error()
		}
		writeJSON(w, status, map[string]string{"message": message})
		return
	}
	writeJSON(w, 200, map[string]string{"id": id})
}

func applyTresSheetAction(ctx context.Context, pool *pgxpool.Pool, operation string, request tresSheetAction) (string, int, error) {
	key := operation + ":" + strings.ToLower(request.RequestID)
	tx, err := pool.Begin(ctx)
	if err != nil {
		return "", 503, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "tres:"+key); err != nil {
		return "", 503, err
	}
	var id string
	err = tx.QueryRow(ctx, "SELECT registration_id FROM public.registration_sync_audit WHERE kind='tres' AND request_id=$1", key).Scan(&id)
	if err == nil {
		return id, 200, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", 503, err
	}
	before, after := []byte("null"), []byte("null")
	if operation == "create" {
		if request.Form == nil {
			return "", 422, errors.New("Заполни поля анкеты")
		}
		reg := *request.Form
		if message := validateTresDiasRegistration(&reg, true); message != "" {
			return "", 422, errors.New(message)
		}
		if reg.Telegram == "" {
			return "", 422, errors.New("Укажи Telegram или другой способ связи")
		}
		id, err = insertTresDiasRegistration(ctx, tx, reg)
		if err == nil {
			err = tx.QueryRow(ctx, "SELECT to_jsonb(r) FROM public.tres_dias_registrations r WHERE id=$1::uuid", id).Scan(&after)
		}
	} else {
		id = strings.TrimSpace(request.ID)
		if !sheetActionUUID.MatchString(id) || strings.TrimSpace(request.Name) == "" {
			return "", 422, errors.New("Укажи ID и полное имя из строки анкеты")
		}
		err = tx.QueryRow(ctx, `DELETE FROM public.tres_dias_registrations AS r
			WHERE id=$1::uuid AND name=$2 RETURNING to_jsonb(r)`, id, strings.TrimSpace(request.Name)).Scan(&before)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", 409, errors.New("Анкета уже удалена или имя не совпадает с ID")
		}
	}
	if err != nil {
		return "", 503, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO public.registration_sync_audit
		(kind,registration_id,request_id,source,before_data,after_data)
		VALUES ('tres',$1,$2,$3,$4::jsonb,$5::jsonb)`, id, key, "sheets-"+operation, string(before), string(after))
	if err != nil {
		return "", 503, err
	}
	if err = tx.Commit(ctx); err != nil {
		return "", 503, err
	}
	return id, 200, nil
}
