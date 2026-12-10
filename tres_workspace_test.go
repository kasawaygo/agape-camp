package main

import "testing"

func TestTransferredServantKeepsUnansweredFields(t *testing.T) {
	row := map[string]any{
		"form_type": "servant", "name": "Тест",
		"birth_date": "2000-01-09", "city": "Пусан",
		"phone": "01011112222", "telegram": "@agape_test", "church": "Агапе",
		"clothing_size": "M", "has_allergies": false, "allergy_details": nil,
		"departments": []any{}, "previous_departments": nil, "read_roe": nil,
		"personal_data_consent": true,
	}
	if err := validateSync("tres", row); err != nil {
		t.Fatal(err)
	}
	if len(row["departments"].([]any)) != 0 || row["previous_departments"] != nil || row["read_roe"] != nil {
		t.Fatal("transfer manufactured servant answers")
	}
	current := map[string]any{"form_type": "participant"}
	edit := syncEdit{Base: map[string]any{"form_type": "participant"}, Changes: map[string]any{"form_type": "servant"}}
	if _, conflicts, err := mergeSync(syncSchemas["tres"], current, edit); err != nil || len(conflicts) > 0 {
		t.Fatalf("role transfer failed: %v %v", err, conflicts)
	}
	row["form_type"] = "unknown"
	if err := validateSync("tres", row); err == nil {
		t.Fatal("unknown role accepted")
	}
}
